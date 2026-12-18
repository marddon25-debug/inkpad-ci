// UniPad's zero-fee Elysium fast exit (lib/bridge/fastExit.ts; contracts in launchpad/contracts/elysium-fastexit, where
// `forge test` + `forge test --match-contract Fork` prove the on-chain half against Elysium's real Inbox). These pin the
// browser's half: the order key both contracts recompute, which orders a deposit pays, and how an order reads.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
// (the reserve job is a server module: its "server-only" marker import is a no-op here, as in server-net.test.mjs)
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/bridge/fastExit.ts");
const E = 10n ** 18n;
const ord = (id, amt, deadline, remaining = amt) => ({ id: BigInt(id), recipient: `0x${String(id).padStart(40, "0")}`, amount: amt, deadline: BigInt(deadline), remaining });

test("order key = keccak256(abi.encode(l2, id, recipient, amount, deadline)) - the vector `cast` computes", () => {
  const k = F.orderKey("0x00000000000000000000000000000000000000E1", { id: 7n, recipient: "0x0000000000000000000000000000000000000B0B", amount: 1_500_000_000_000_000_000n, deadline: 1_800_000_300n });
  assert.equal(k, "0x104c3347e2cb396227733daa51f1b525b2c28d6bf42b417992e3b0d1d920bae7");
});

test("a deposit pays the oldest orders first, partially fills the last, carries the rest", () => {
  const now = 1000;
  const open = [ord(3, 2n * E, now + 200), ord(1, E / 2n, now + 100), ord(2, 3n * E, now + 150)];
  const p = F.planFill(4n * E, open, now);
  assert.deepEqual(p.refs.map((r) => r.id), [1n, 2n, 3n]);
  assert.deepEqual(p.amounts, [E / 2n, 3n * E, E / 2n]);
  assert.equal(p.paid, 4n * E);
  assert.equal(p.carry, 0n);
  const big = F.planFill(10n * E, open, now);
  assert.equal(big.paid, 5n * E + E / 2n);
  assert.equal(big.carry, 10n * E - big.paid, "the rest of the deposit reaches Elysium in the same message");
  assert.deepEqual(big.refs[2], { id: 3n, recipient: open[0].recipient, amount: 2n * E, deadline: BigInt(now + 200) }, "refs describe the WHOLE order, not the remaining part");
});

test("never an order near its deadline, already paid, or past the batch cap; null means a plain deposit", () => {
  const now = 1000;
  assert.equal(F.planFill(E, [ord(1, E, now + F.FILL_MARGIN_S - 1)], now), null, "inside the signing margin");
  assert.equal(F.planFill(E, [ord(1, E, now + 300, 0n)], now), null, "nothing left to pay");
  assert.equal(F.planFill(E, [ord(1, E, now + 300, 2n * E)], now), null, "remaining can't exceed the order");
  assert.equal(F.planFill(0n, [ord(1, E, now + 300)], now), null);
  assert.equal(F.planFill(E, [], now), null);
  const many = Array.from({ length: 30 }, (_, i) => ord(i + 1, E / 100n, now + 300 + i));
  assert.equal(F.planFill(E, many, now).refs.length, F.FAST_EXIT_MAX_BATCH);
  const dust = F.planFill(E + 10n ** 14n, [ord(1, E, now + 300), ord(2, E, now + 301)], now);
  assert.equal(dust.refs.length, 1, "a leftover below MIN_FILL_WEI is carried, not a dust line");
});

test("order phases, from Elysium's record plus HyperEVM's filled(key)", () => {
  const o = { amount: E, deadline: 2000n, closed: false };
  assert.equal(F.orderPhase(o, 0n, 1500), "waiting");
  assert.equal(F.orderPhase(o, E / 2n, 1500), "partly-paid");
  assert.equal(F.orderPhase(o, E, 1500), "paid");
  assert.equal(F.orderPhase(o, E, 9e9), "paid", "fully paid stays paid");
  assert.equal(F.orderPhase(o, 0n, 2001), "unmatched");
  assert.equal(F.orderPhase({ ...o, closed: true }, E / 4n, 2100), "refunded");
  assert.equal(F.orderPhase(o, 0n, 2001 + F.FAST_EXIT_RECLAIM_DELAY_S), "reclaimable");
});

test("ticket terms: 2x the live submission fee and Elysium gas price, floor 0.1 gwei; cost = sub + gas x price", () => {
  const t = F.ticketTerms(1000n, F.fillGasLimit(3), 5n * 10n ** 7n);
  assert.equal(t.maxSubmissionCost, 2001n);
  assert.equal(t.maxFeePerGas, 10n ** 8n);
  assert.equal(F.ticketCost(t), 2001n + F.fillGasLimit(3) * 10n ** 8n);
  assert.ok(F.fillGasLimit(3) >= 2n * 111_556n, "≥ 2x the fork-measured onFills gas for 3 lines");
  assert.ok(F.fillGasLimit(20) >= 2n * 512_597n, "≥ 2x the fork-measured 20-line redeem");
  assert.equal(F.fillDataLen(1), 4 + 128 + 3 * 64);
});

test("two pairs, each at ONE address on both chains, exactly the addresses the generated deploy data lands on", async () => {
  const G = await import("../lib/generated/fastExitDeploy.ts");
  assert.equal(F.FAST_EXIT_DEPLOYER, G.FAST_EXIT_DEPLOYER);
  assert.equal(F.FAST_EXIT_PAIRS.HYPE.address, G.FAST_EXIT_PAIR_HYPE);
  assert.equal(F.FAST_EXIT_PAIRS.USDC.address, G.FAST_EXIT_PAIR_USDC);
  assert.notEqual(F.FAST_EXIT_PAIRS.HYPE.address, F.FAST_EXIT_PAIRS.USDC.address);
  // the contracts' own ceilings (UniFastExitDeployer.CAP_*), and the size up to which an order is paid before its batch is posted
  assert.equal(F.FAST_EXIT_PAIRS.HYPE.contractMax, 1000n * E);
  assert.equal(F.FAST_EXIT_PAIRS.USDC.contractMax, 100_000n * 10n ** 6n);
  assert.equal(F.FAST_EXIT_MAX_WEI, 10n * E);
  assert.equal(F.FAST_EXIT_PAIRS.USDC.l1Token, "0xb88339CB7199b77E23DB6E890353E22632Ba630f");
  // the reviewed code, by hash, per chain: four different contracts
  const hashes = [F.FAST_EXIT_PAIRS.HYPE, F.FAST_EXIT_PAIRS.USDC].flatMap((p) => [p.codeHash[999], p.codeHash[99901]]);
  assert.equal(new Set(hashes).size, 4);
  for (const h of hashes) assert.match(h, /^0x[0-9a-f]{64}$/);
  assert.equal(F.FAST_EXIT_PAIRS.USDC.l2Token, "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65");
  assert.equal(F.fastPair("usdc").asset, "USDC");
  assert.equal(F.fastPair("KHYPE"), null);
  // the deployer takes exactly two creation codes per chain: HyperEVM's receivers, Elysium's escrows
  assert.deepEqual(Object.keys(G.FAST_EXIT_CREATION_CODE), ["999", "99901"]);
  for (const c of [999, 99901]) assert.equal(G.FAST_EXIT_CREATION_CODE[c].length, 2);
});

test("a depositor's match never takes an order above 10 HYPE, however large the escrow allows", () => {
  const now = 1000;
  const p = F.planFill(100n * E, [ord(1, 50n * E, now + 500), ord(2, 2n * E, now + 500)], now);
  assert.deepEqual(p.refs.map((r) => r.id), [2n]);
  assert.equal(p.carry, 98n * E);
});

test("the waits a user can pick sit inside the contract's 1 min - 1 h window, default first", () => {
  assert.deepEqual([...F.FAST_EXIT_WINDOWS_S], [300, 900, 3600]);
  assert.equal(F.FAST_EXIT_WINDOWS_S[0], F.FAST_EXIT_WINDOW_S);
  for (const w of F.FAST_EXIT_WINDOWS_S) assert.ok(w >= 60 && w <= 3600 && w > F.FILL_MARGIN_S);
});

const HYPE = F.FAST_EXIT_PAIRS.HYPE, USDC = F.FAST_EXIT_PAIRS.USDC;
const caps = { perOrder: 5n * E, daily: 20n * E, maxAway: 30n * E, perRecipient: 6n * E };
const cand = (id, amt, deadline, extra = {}) => ({ ...ord(id, amt, deadline), safe: false, ...extra });

test("the reserve pays smallest first, whole orders only, inside every limit at once", () => {
  const now = 1000, open = [cand(1, 4n * E, now + 300), cand(2, E / 2n, now + 300), cand(3, 2n * E, now + 300), cand(4, 6n * E, now + 300)];
  const p = F.pickFills(open, HYPE, caps, [], 0n, 100n * E, now);
  assert.deepEqual(p.refs.map((r) => r.id), [2n, 3n, 4n].slice(0, 2).concat([1n]), "0.5, 2, 4: the 6 HYPE order is above the per-order limit");
  assert.deepEqual(p.amounts, [E / 2n, 2n * E, 4n * E]);
  assert.equal(p.paid, 6n * E + E / 2n);
  // balance: only what the wallet can spend
  assert.deepEqual(F.pickFills(open, HYPE, caps, [], 0n, 2n * E + E / 2n, now).refs.map((r) => r.id), [2n, 3n]);
  // 24 h limit: 18.5 already paid today leaves 1.5
  const day = [{ t: now - 100, recipient: "0x00000000000000000000000000000000000000aa", amount: 18n * E + E / 2n }];
  assert.deepEqual(F.pickFills(open, HYPE, caps, day, 0n, 100n * E, now).refs.map((r) => r.id), [2n]);
  // "away" limit: 29 of 30 already out leaves 1
  assert.deepEqual(F.pickFills(open, HYPE, caps, [], 29n * E, 100n * E, now).refs.map((r) => r.id), [2n]);
  assert.equal(F.fillerRoom(caps, day, 29n * E, 100n * E), E, "the smallest of balance, 24 h room and away room");
  assert.equal(F.fillerRoom(caps, [], 31n * E, 100n * E), 0n, "never negative");
});

test("the reserve skips an order near its deadline, a part-paid order's paid part, and a recipient over their limit", () => {
  const now = 1000;
  assert.equal(F.pickFills([cand(1, E, now + F.FILL_MARGIN_S - 1)], HYPE, caps, [], 0n, 100n * E, now).refs.length, 0);
  const part = F.pickFills([cand(1, 4n * E, now + 300, { remaining: E })], HYPE, caps, [], 0n, 100n * E, now);
  assert.deepEqual(part.amounts, [E], "pays what is left, and describes the WHOLE order");
  assert.equal(part.refs[0].amount, 4n * E);
  const same = { recipient: "0x00000000000000000000000000000000000000Aa" };
  const day = [{ t: now - 10, recipient: "0x00000000000000000000000000000000000000aA", amount: 5n * E }];
  const p = F.pickFills([cand(1, 2n * E, now + 300, same), cand(2, 3n * E, now + 300)], HYPE, caps, day, 0n, 100n * E, now);
  assert.deepEqual(p.refs.map((r) => r.id), [2n], "5 paid + 2 would pass that recipient's 6 per 24 h (addresses compared without case)");
  assert.equal(F.pickFills([cand(1, E, now + 300), cand(2, E, now + 300), cand(3, E, now + 300)], HYPE, caps, [], 0n, 100n * E, now, 1).refs.length, 1, "one line when asked");
});

test("above the instant size the reserve waits for Elysium's batch; never above the escrow's own ceiling", () => {
  const now = 1000, big = { ...caps, perOrder: 2000n * E, daily: 5000n * E, maxAway: 5000n * E, perRecipient: 5000n * E };
  assert.equal(F.pickFills([cand(1, 11n * E, now + 3000)], HYPE, big, [], 0n, 9000n * E, now).refs.length, 0, "11 HYPE, batch not posted yet");
  assert.equal(F.pickFills([cand(1, 11n * E, now + 3000, { safe: true })], HYPE, big, [], 0n, 9000n * E, now).refs.length, 1);
  assert.equal(F.pickFills([cand(1, 1001n * E, now + 3000, { safe: true })], HYPE, big, [], 0n, 9000n * E, now).refs.length, 0);
  const u = 10n ** 6n, ucaps = { perOrder: 5000n * u, daily: 9000n * u, maxAway: 9000n * u, perRecipient: 9000n * u };
  assert.equal(F.pickFills([cand(1, 1000n * u, now + 300)], USDC, ucaps, [], 0n, 9000n * u, now).refs.length, 1, "1,000 USDC is instant");
  assert.equal(F.pickFills([cand(1, 1001n * u, now + 300)], USDC, ucaps, [], 0n, 9000n * u, now).refs.length, 0);
});

test("what the page may promise: only what the reserve's live numbers cover, and it says why not", () => {
  const st = (room, perOrder = 5n * E, perRecipient = 6n * E, live = true) => ({ live, reserve: { perOrder: String(perOrder), room: String(room), perRecipient: String(perRecipient) } });
  assert.deepEqual(F.reserveCover(E, HYPE, st(3n * E)), { cover: "instant", max: 3n * E });
  assert.deepEqual(F.reserveCover(4n * E, HYPE, st(3n * E)), { cover: "no", max: 3n * E, why: "busy" });
  assert.deepEqual(F.reserveCover(6n * E, HYPE, st(100n * E)), { cover: "no", max: 5n * E, why: "size" });
  assert.equal(F.reserveCover(12n * E, HYPE, st(100n * E, 50n * E, 50n * E)).cover, "soon", "above 10 HYPE: paid once the batch is posted");
  assert.deepEqual(F.reserveCover(E, HYPE, { live: true, reserve: null }), { cover: "no", max: 0n, why: "off" }, "no reserve running: nothing is promised");
  assert.equal(F.reserveCover(E, HYPE, st(3n * E, 5n * E, 6n * E, false)).cover, "no", "contracts not deployed");
  assert.equal(F.reserveCover(E, HYPE, undefined).cover, "no");
  assert.equal(F.reserveCover(0n, HYPE, st(3n * E)).cover, "no");
  assert.deepEqual(F.FAST_EXIT_OFF, { HYPE: { live: false, reserve: null }, USDC: { live: false, reserve: null } }, "what the page assumes until the server answers");
});

test("the way home sets the pace: a longer challenge period shrinks the 24 h limit, an unread one counts as a week", () => {
  const c = { perOrder: E, daily: 45n * E, maxAway: 50n * E, perRecipient: 10n * E };
  assert.equal(F.effectiveCaps(c, 1.1 * 86_400).daily, 45n * E, "a 1.1-day cycle: 50 / 1.1 = 45.4, the owner's 45 stands");
  assert.equal(F.effectiveCaps(c, 5.6 * 86_400).daily, (50n * E * 86_400n) / BigInt(Math.round(5.6 * 86_400)), "a 5.6-day cycle: 8.9 a day");
  assert.ok(F.effectiveCaps(c, 11.5 * 86_400).daily < 5n * E, "the period raised to 1,000,000 blocks: under 5 a day");
  assert.equal(F.effectiveCaps(c, null).daily, (50n * E) / 7n, "unread: a week assumed");
  assert.equal(F.effectiveCaps(c, 0).daily, (50n * E) / 7n);
  assert.equal(F.effectiveCaps(c, 3600).daily, 45n * E, "a shorter cycle never RAISES the owner's limit");
  const e = F.effectiveCaps(c, 5.6 * 86_400);
  assert.deepEqual([e.perOrder, e.maxAway, e.perRecipient], [c.perOrder, c.maxAway, c.perRecipient], "only the 24 h limit moves");
});

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
test("wiring: nothing is sent to an undeployed pair; the reserve fails closed, runs on the leader, and never logs its key", () => {
  const client = read("lib/client/fastExit.ts");
  for (const fn of ["openFastExit", "depositWithFills", "cancelFastExit"]) {
    const body = client.slice(client.indexOf(`export async function ${fn}`));
    assert.match(body.slice(0, body.indexOf("\n}\n")), /await assertDeployed\(/, `${fn} checks the chain for the contract before signing`);
  }
  const filler = read("lib/server/fastExitFiller.ts");
  assert.match(filler, /if \(!got\.read\) return null;/, "an unreadable ledger is unknown, not empty");
  assert.match(filler, /if \(!L\) \{ M\.lastError = "ledger store unreachable: nothing paid this pass"/);
  assert.match(filler, /await saveLedger\(me\);\n      const spentNow = /, "a payout is written down before it is sent");
  assert.match(filler, /publish\(spendable > spentNow \? spendable - spentNow : 0n\);/, "and the page's numbers drop before it is sent");
  assert.doesNotMatch(filler, /console\.log\([^)]*FASTEXIT_FILLER_KEY|log\([^)]*\bk\b[,)]/, "the key never reaches a log line");
  assert.match(filler, /const ok = await stillOpen\(asset, chosen\);/, "every order is re-read from Elysium before it is paid");
  // what the reserve's key signs, and nothing else: every write in the job, by its function name
  const writes = [...filler.matchAll(/functionName: "(\w+)", args: \[[^\]]*\](?:, value)?/g)].map((m) => m[1]);
  const signed = new Set([...filler.matchAll(/wallet\(acct\)\.writeContract\(\{[^}]*functionName: "(\w+)"/g)].map((m) => m[1]));
  assert.deepEqual([...signed].sort(), ["approve", "cancel", "executeTransaction", "fill", "transfer"], "fill, cancel, the USDC approval fill needs, the claim, and the sweep's USDC transfer");
  assert.ok(writes.length >= signed.size);
  assert.match(filler, /functionName: "approve", args: \[pair\.address, /, "the approval is to the pair's own receiver only");
  assert.match(filler, /functionName: "transfer", args: \[FASTEXIT_OWNER, u\]/, "the only token transfer goes to the owner");
  assert.deepEqual([...filler.matchAll(/sendTransaction\(\{ to: ([\w.!]+),/g)].map((m) => m[1]), ["NET.inbox!", "FASTEXIT_OWNER"], "plain sends: its own Elysium tx through the inbox, and the sweep to the owner");
  assert.match(filler, /export const FASTEXIT_OWNER: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";/);
  assert.match(filler, /functionName: "withdrawEth", args: \[me\]/, "HYPE comes home to itself");
  assert.match(filler, /functionName: "outboundTransfer", args: \[pair\.l1Token!, me, amount, "0x"\]/, "USDC comes home to itself");
  assert.match(filler, /caps = effectiveCaps\(capsOf\(asset\), await cycleS\(\)\)/, "the limits follow the challenge period as read from the rollup");
  const chain = read("lib/server/fastExitChain.ts");
  assert.match(chain, /keccak256\(a!\) === pair\.codeHash\[999\] && keccak256\(b!\) === pair\.codeHash\[99901\] \? "ok" : "mismatch"/, "live = the reviewed code on both chains, by hash");
  assert.match(chain, /export const pairLive = async \(asset: FastAsset\): Promise<boolean> => \(await pairCode\(asset\)\) === "ok";/);
  assert.match(filler, /if \(!\(await pairLive\(asset\)\)\) continue;/, "the reserve touches nothing else");
  assert.match(client, /if \(keccak256\(code\) !== FAST_EXIT_PAIRS\[asset\]\.codeHash\[chainId\]\) throw/, "the browser checks the same hash before signing");
  const delay = read("lib/server/elysiumExitDelay.ts");
  assert.match(delay, /functionName: "confirmPeriodBlocks"/, "read from the rollup");
  assert.doesNotMatch(delay + read("lib/bridge/elysium.ts") + read("lib/multichain/elysium.ts"), /483_840|483840/, "no challenge period written down as a number");
  // the wait is read at boot on EVERY machine (no key, not leader-only), drives itself afterwards, and says what happened
  const instr = read("instrumentation.ts");
  // (pinned by structure, not by distance to bootWarmer: other every-machine boots sit between the two)
  const leaderOpen = instr.indexOf("if (leader) {"), leaderClose = instr.indexOf("\n    }\n", leaderOpen);
  assert.ok(leaderOpen > 0 && leaderClose > instr.indexOf("bootFastExitFiller();") && leaderClose > instr.indexOf("bootOpsWalletsWatch();"), "the leader-only block closes after the acting jobs");
  assert.ok(instr.indexOf("bootElysiumExitDelay();") > leaderClose && instr.indexOf("bootElysiumExitDelay();") < instr.indexOf("bootWarmer();"), "after the leader-only block");
  assert.equal(instr.indexOf("bootElysiumExitDelay"), instr.indexOf("bootElysiumExitDelay", leaderClose), "and named nowhere before it closes");
  const leaderBlock = instr.slice(instr.indexOf("if (leader) {"), instr.indexOf("// The Elysium exit wait"));
  assert.doesNotMatch(leaderBlock, /bootElysiumExitDelay/, "not inside the leader-only block");
  assert.doesNotMatch(read("lib/server/elysiumExitDelayBoot.ts"), /FASTEXIT_FILLER_KEY|isLeader/, "needs no key and no leader");
  assert.match(delay, /log\(`read: period \$\{M\.value!\.periodBlocks\} blocks/, "one line on success");
  assert.match(delay, /log\(`read failed \(\$\{M\.lastError\}\); again in /, "one line on failure");
  assert.match(delay, /schedule\(REFRESH_MS\);/, "hourly on its own timer");
  assert.match(delay, /if \(!M\.value && M\.run\) await Promise\.race\(\[M\.run, sleep\(10_000\)\]\);/, "a request during the first read waits for it");
  // a secret that isn't a private key (the owner once set the literal "..."): off, one line, never the value, never a throw
  assert.match(read("lib/server/fastExitKeyNotice.ts"), /export const FASTEXIT_KEY_NOTICE = "\[fastexit\] key is not a valid private key; reserve off";/);
  assert.match(filler, /if \(fillerKey\(\) === "invalid"\) warnInvalidKeyOnce\(\);/);
  assert.match(read("lib/server/fastExitFillerBoot.ts"), /if \(!\/\^\(0x\)\?\[0-9a-fA-F\]\{64\}\$\/\.test\(key\)\) \{ warnInvalidKeyOnce\(\); return; \}/, "boot: no pinger at all for a malformed key");
  assert.equal((filler + read("lib/server/fastExitFillerBoot.ts")).includes("console.log(\"[fastexit] key"), false, "neither file prints the line itself: one shared once-per-process notice");
  for (const f of ["lib/server/fastExitFiller.ts", "lib/server/fastExitFillerBoot.ts"]) assert.doesNotMatch(read(f), /console\.log\([^)]*(\$\{key\}|\$\{k\}|\$\{raw\}|, key\)|, k\)|, raw\))/, `${f}: the secret's value is never printed`);
  assert.match(read("components/owner/FastExitDeploy.tsx"), /Filler key set but invalid/, "the owner card says so instead of looking ready or unset");
  const boot = read("instrumentation.ts");
  assert.match(boot.slice(boot.indexOf("if (leader) {")), /bootFastExitFiller\(\);/, "leader machine only");
  const tick = read("app/api/elysium/fastexit/tick/route.ts");
  assert.match(tick, /if \(!secret \|\| !got \|\| got !== secret\) return NextResponse\.json\(\{ error: "forbidden" \}, \{ status: 403 \}\);/);
  for (const r of ["app/api/elysium/fastexit/route.ts", "app/api/elysium/fastexit/reserve/route.ts"]) assert.match(read(r), /const replay = leaderReplay\(\);\n  if \(replay\) return replay;/, `${r}: a follower hands it to the leader`);
  const ui = read("components/bridge/ElysiumBridge.tsx");
  assert.match(ui, /const cover = reserveCover\(amountRaw, pair, fx\[symbol\]\);/, "the promise comes from the reserve's live numbers");
  assert.match(ui, /UniPad&apos;s reserve can&apos;t pay this/, "and the page says so when it can't");
  assert.match(ui, /const fastOn = dir === "out" && fx\[symbol\]\.live && !!fx\[symbol\]\.reserve;/, "no reserve running = the fast route isn't offered at all");
  assert.match(read("components/UnifiedBridge.tsx"), /const elyFreeOn = !!elyFree\?\.live && !!elyFree\.reserve;/);
  assert.doesNotMatch(ui + read("components/bridge/FastExitOrders.tsx") + read("components/owner/FastExitDeploy.tsx"), /[\u2013\u2014]/, "no em/en dashes in the copy");
});

test("a malformed reserve key keeps the reserve off without throwing, and is reported by shape only", async () => {
  const keep = { k: process.env.FASTEXIT_FILLER_KEY, m: process.env.FASTEXIT_FILLER };
  const lines = [], orig = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    delete process.env.FASTEXIT_FILLER;
    delete globalThis.__fastExitKeyWarned;
    // v466 logged the line twice on the leader: once from the boot file, once from the job on its first request.
    // Both run here, boot first as in production; the line must appear exactly once in the whole process.
    process.env.FASTEXIT_FILLER_KEY = "...";
    const bootMod = await import("../lib/server/fastExitFillerBoot.ts");
    bootMod.bootFastExitFiller();
    assert.equal(process.env.FASTEXIT_TICK_SECRET, undefined, "boot started no pinger for a malformed key");
    const job = await import("../lib/server/fastExitFiller.ts");
    for (const bad of ["...", "0x1234", "my key", "0x" + "g".repeat(64), " "]) {
      process.env.FASTEXIT_FILLER_KEY = bad;
      assert.equal(job.fillerKey(), bad.trim() ? "invalid" : "none");
      assert.equal(job.fillerAddress(), null);
      const r = await job.fillerTick();
      assert.equal(r.ran, false);
      assert.equal(job.reserveStatus("HYPE"), null, "the page is told there is no reserve");
    }
    process.env.FASTEXIT_FILLER_KEY = "...";
    assert.match((await job.fillerTick()).skipped, /not a valid private key/);
    const rep = await job.fillerReport();
    assert.equal(rep.key, "invalid");
    assert.equal(rep.address, null);
    assert.equal(lines.filter((l) => l === "[fastexit] key is not a valid private key; reserve off").length, 1, "said once, not every pass");
    assert.ok(lines.every((l) => !l.includes("my key") && !l.includes("0x1234")), "no value in any log line");
    // a real key, with or without 0x, is the same wallet
    const hex = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // a published test key (anvil #1)
    process.env.FASTEXIT_FILLER_KEY = hex;
    const a1 = job.fillerAddress();
    process.env.FASTEXIT_FILLER_KEY = "0x" + hex;
    assert.equal(job.fillerKey(), "ok");
    assert.equal(job.fillerAddress(), a1);
    assert.equal(a1, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    delete process.env.FASTEXIT_FILLER_KEY;
    assert.equal(job.fillerKey(), "none");
    assert.equal((await job.fillerTick()).skipped, "no reserve configured");
  } finally {
    console.log = orig;
    if (keep.k === undefined) delete process.env.FASTEXIT_FILLER_KEY; else process.env.FASTEXIT_FILLER_KEY = keep.k;
    if (keep.m === undefined) delete process.env.FASTEXIT_FILLER; else process.env.FASTEXIT_FILLER = keep.m;
  }
});
