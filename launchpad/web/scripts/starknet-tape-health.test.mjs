// The 2026-12-06 stall ("launchpad is stuck in price updates and trades"): the $STARKPAD tape showed a 5 h old
// newest trade while the price ran 2x. Pinned here:
//  1. the outlier guard keeps a real sustained 2x run (the stored tape of that morning), dropping only the old
//     10-100x multi-pool blends;
//  2. the lag rule (tapeLag) flags a tape > 2 min behind a pool that traded in the last 5 min, never a quiet pool;
//  3. a partial market read still records its fills, and a node that keeps refusing is benched exponentially and
//     left out of every node loop (OnFinality's spent quota cost every read ~0.4 s and failed whole batches);
//  4. injected wallets whose request() is not a Promise never throw "a.request(...).catch is not a function".
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");
const MAIN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779:0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:3402823669209384634633746074317682114:20000:3069102572858550488022502642881126124465979142652634102034663754929745927506";

test("the guard keeps a real sustained 2x run and drops only the old blends", () => {
  const probe = `
globalThis.fetch = async () => new Response("offline", { status: 503 });
const M = await import(${JSON.stringify(WEB + "lib/server/starknet/market.ts")});
const fx = JSON.parse((await import("node:fs")).readFileSync(${JSON.stringify(WEB + "scripts/fixtures/starknet-starkpad-run2x.json")}, "utf8")).trades;
const out = (kept) => { const s = new Set(kept); return fx.filter((t) => !s.has(t)).map((t) => [t.time, t.priceUsd, t.pool === ${JSON.stringify(MAIN)}]); };
// as the terminal reads it (no main pool given), and as the market read does (main pool known); and a live poll's window
const win = fx.slice(-120);
console.log(JSON.stringify({ n: fx.length, plain: out(M.sane(fx)), main: out(M.sane(fx, ${JSON.stringify(MAIN)})), win: win.length - M.sane(win).length, first: fx[0].priceUsd, last: fx.at(-1).priceUsd }));`;
  const r = JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }).trim().split("\n").at(-1));
  assert.ok(r.n > 600, "the real morning's tape");
  for (const dropped of [r.plain, r.main]) {
    assert.ok(dropped.length <= 6, `only the blends go: ${JSON.stringify(dropped)}`);
    for (const [, p] of dropped) assert.ok(p > 3e-4 || p < 2e-5, `a dropped fill is a blend (3x+ off a 0.00004-0.0001 market): ${p}`);
  }
  assert.equal(r.win, 0, "a live poll's newest 120 fills all pass");
});

test("tape lag: > 2 min behind a trading pool is flagged; a quiet pool never is", async () => {
  register(new URL("./ts-esm-hook.mjs", import.meta.url));
  const { tapeLag, TAPE_LAG_S } = await import("../lib/server/tapeHealth.ts");
  const now = 1_796_549_000;
  const trading = { buys: { m5: 16 }, sells: { m5: 6 } };
  const quiet = { buys: { m5: 0 }, sells: { m5: 0 } };
  assert.equal(TAPE_LAG_S, 120);
  assert.equal(tapeLag(now - 30, trading, now), null);
  assert.equal(tapeLag(now - 5.7 * 3600, trading, now), 5.7 * 3600, "the 2026-12-06 stall");
  assert.equal(tapeLag(0, trading, now), Infinity, "nothing stored while it trades");
  assert.equal(tapeLag(now - 6 * 3600, quiet, now), null);
  assert.equal(tapeLag(now - 6 * 3600, null, now), null);
});

test("a partial read records its fills; the lag check runs on every snapshot", () => {
  const src = read("lib/server/tradeIndexer.ts");
  const snap = src.slice(src.indexOf("async function snapshot("), src.indexOf("async function runTerm("));
  assert.doesNotMatch(snap, /return prev\.v;\n\s*const \{ trades/, "no early return before record()");
  assert.match(snap, /if \(landed\.length\) \(record\(st, landed\)/); // (pending, pre-confirmed fills are never stored: 2026-12-07)
  assert.match(snap, /tapeHealth\(st,/);
  assert.match(src, /console\.warn\(`\[tape\]/);
});

test("refusing nodes: exponential bench, left out of every node loop, refusals reported", () => {
  const rpc = read("lib/server/starknet/rpc.ts");
  assert.match(rpc, /BENCH_MS \* 2 \*\* Math\.min\(x\.strikes/);
  assert.match(rpc, /BENCH_MAX_MS = 300_000/);
  assert.match(rpc, /x\.strikes < 2 \|\| x\.benchUntil <= now/);
  assert.match(rpc, /-32029/, "OnFinality's refusal code");
  for (const f of ["lib/server/starknet/market.ts", "lib/server/starknet/aggregator.ts", "lib/server/terminal.ts"]) assert.match(read(f), /snNodeRefused\(/, f);
});

test("quotes: pool-only reads start before the slowest venue", () => {
  const s = read("lib/server/starknet/swap.ts");
  const plan = s.slice(s.indexOf("export async function planSwap("));
  assert.ok(plan.indexOf("const preP = poolP.then(") < plan.indexOf("const [avnu, pool, nonce, strkBal, routed, ekSplit] = await Promise.all("));
  assert.ok(plan.indexOf("const poolFeeP = launchPoolFee(") < plan.indexOf("const [avnu, pool, nonce, strkBal, routed, ekSplit]"));
  assert.doesNotMatch(plan, /poolFee: await launchPoolFee\(/);
});

test("wallet request() is always wrapped in a real Promise before .then/.catch", () => {
  for (const f of ["lib/client/communityWallets.ts", "lib/client/evmSend.ts", "lib/client/revoke.ts", "lib/client/multichain.ts", "lib/client/tools/actions.ts", "components/starknet/bridgeInEngine.ts"]) {
    for (const line of read(f).split("\n")) {
      if (/\.request\(\{.*\}( as never)?\)\.(catch|then)\(/.test(line)) assert.match(line, /Promise\.resolve\(\)\.then\(\(\) => [\w.]+\.request\(/, `${f}: ${line.trim().slice(0, 100)}`);
    }
  }
  assert.match(read("lib/client/communityWallets.ts"), /function req\(target/);
});

test("quotes: every leg has a hard deadline (a hung venue never holds the quote; 2026-12-06 a live quote took 25 s)", () => {
  const s = read("lib/server/starknet/swap.ts");
  assert.match(s, /const LEG_MS = r\.quoteOnly === true \? 2_500 : 4_000;/);
  for (const leg of ["boxed(avnuCalls(", "boxed(ekuboRouted(", "boxed(swapFeeFor(", "boxed(simulateCalls(", "boxed(snNonce(", "boxed(launchPoolFee(", "boxed(pricePre("]) assert.ok(s.includes(leg), leg);
  assert.match(s, /\}\)\(\), LEG_MS, null, legLate\);/, "the pool leg");
  assert.match(s, /boxed\(planRoute\(sellA, buyA, ekIn, router\), LEG_MS, null as RouterPlan \| null, legLate\)/, "the router leg");
});

test("tape lag fast lane: $STARKPAD and active Starknet pools poll every 2-5 s in their own lane (2026-12-06 median 11 s)", () => {
  const s = read("lib/server/tradeIndexer.ts");
  assert.match(s, /const SN_ALWAYS = new Set\(\[BigInt\("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"\)\]\)/);
  assert.match(s, /\|\| snFast\(st, now\)/, "Starknet term streams take the fast lane");
  assert.match(s, /now - st\.viewed < WARM_MS \|\| snAlways\(st\)/, "$STARKPAD runs even unviewed");
  assert.match(s, /snAlways\(st\) \|\| hot \|\| termHot\(st, now\) \? 2_000 : now - \(snActive\.get\(st\.id\) \?\? 0\) < 300_000 \? 5_000 : 0/);
});

test("sell sizes are quoted ahead on the token page, keyed like quote() (2026-12-07: switching to Sell was slow)", () => {
  const s = read("components/starknet/SwapBox.tsx");
  const fx = s.slice(s.indexOf("// Sell sizes quoted ahead"), s.indexOf("/** Before the quote lands"));
  assert.match(fx, /\[25n, 50n, 75n, 100n\]\.map\(\(pc\) => rawToDecimal\(\(tokRaw \* pc\) \/ 100n, token\.decimals\)\)/, "the same amounts the % chips set");
  // (2026-12-07 buy-speed pass: one normalized key, ckOf, for the prefetch and quote(); the prefetch is a price quote)
  assert.match(fx, /quoteCache\.get\(ckOf\(address, tokA, pay, v, slip\)\)/);
  assert.match(s, /const ck = ckOf\(taker, sell\.address, buy\.address, amount, slip\);/, "quote() looks up the same key");
  assert.match(fx, /askPlan\(address, tokA, pay, v, slip, true\)/);
  assert.match(fx, /\}, onSell \? 0 : 2_500\);/, "at once when the box turns to Sell");
});

test("Sell chips: padded holding and unpadded pick resolve the same balance; chips never hidden", async () => {
  const { rawMap, rawFor } = await import("../lib/client/snRaw.ts");
  const padded = "0x039db4f1b7c2a5c6e0d4a0b2d8a9c3e7f6a1b2c3d4e5f60718293a4b5c6d7e8f";
  const unpadded = "0x39db4f1b7c2a5c6e0d4a0b2d8a9c3e7f6a1b2c3d4e5f60718293a4b5c6d7e8f";
  const m = rawMap([{ address: padded, raw: "123456789000000000000" }, { address: "junk", raw: "1" }]);
  assert.equal(rawFor(m, unpadded), 123456789000000000000n);
  assert.equal(rawFor(m, padded), 123456789000000000000n);
  assert.equal(rawFor(m, padded.toUpperCase().replace("0X", "0x")), 123456789000000000000n);
  const m2 = rawMap([{ address: unpadded, raw: "0" }]);
  assert.equal(rawFor(m2, padded), 0n, "a read zero is 0, not unknown");
  assert.equal(rawFor(m, "0x1234"), undefined, "not read = undefined (shown as -)");
  assert.equal(rawFor(m, null), undefined);
  const src = readFileSync(new URL("../components/starknet/SwapBox.tsx", import.meta.url), "utf8");
  assert.match(src, /useStarknetBalances\(address \|\| null, \[sell\?\.address, buy\?\.address, token\?\.address\]\)/, "page token always in the balance read");
  assert.match(src, /const sellRaw = sell \? rawFor\(rawByNum, sell\.address\)/);
  assert.match(src, /data-swap-chips-wait[\s\S]*\["25%", "50%", "75%", "Max"\][\s\S]*disabled/, "chips render disabled while loading");
  assert.match(src, /data-swap-slider-wait[\s\S]*disabled/, "slider renders disabled while loading");
});

test("old Cairo-0 proxy account: dry run retried in the legacy layout; refused everywhere still blocks, with a readable message; raw trace never shown", () => {
  const probe = `
const ACCT = "0x07b851a7f42a4d1f08cf1540e379699371521eb4be70b7c0cdd665ccfffac852";
// The exact live shape (2026-12-06, a real user's account): every frame is the sender itself.
const ACCOUNT_ERR = "Transaction execution has failed:\\n0: Error in the called contract (contract address: " + ACCT + ", class hash: 0x03530cc4759d78042f1b543bf797f5f3d647cde0388c33734cf91b7f7b9314a9, selector: 0x015d40a3d6ca2ac30f4031e42be28da9b056fef9bb7357ac5e85627ee876e5ad):\\nError at pc=0:12:\\nCairo traceback (most recent call last):\\nUnknown location (pc=0:161)\\nUnknown location (pc=0:147)\\n\\n1: Error in a library call (contract address: " + ACCT + ", class hash: 0x0309c042d3729173c7f2f91a34f04d8c509c1b292d334679ef1aabf8da0899cc, selector: 0x015d40a3d6ca2ac30f4031e42be28da9b056fef9bb7357ac5e85627ee876e5ad):\\nError at pc=0:39:";
// The exact live shape (2026-12-09, an Argent wallet buying 20 STRK with 16.4): only the account's frame, the inner
// reason inside Argent's multicall-failed. That is the trade failing (short balance), not the account refusing.
const INNER_ERR = "Transaction execution has failed:\\n0: Error in the called contract (contract address: " + ACCT + ", class hash: 0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f, selector: 0x015d40a3d6ca2ac30f4031e42be28da9b056fef9bb7357ac5e85627ee876e5ad):\\nExecution failed. Failure reason:\\n(0x617267656e742f6d756c746963616c6c2d6661696c6564 ('argent/multicall-failed'), 0x0 (''), 0x45524332303a20696e73756666696369656e742062616c616e6365 ('ERC20: insufficient balance'), 0x454e545259504f494e545f4641494c4544 ('ENTRYPOINT_FAILED')).\\n";
const ROUTE_ERR = ACCOUNT_ERR + "\\n\\n2: Error in the called contract (contract address: 0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e, class hash: 0x1, selector: 0x2):\\nError at pc=0:7:";
let mode = "legacyOk"; const sims = [];
globalThis.fetch = async (_u, init) => {
  const body = JSON.parse(init.body);
  const one = (q) => {
    if (q.method === "starknet_getNonce") return "0x22";
    if (q.method === "starknet_simulateTransactions") {
      const tx = q.params.transactions[0];
      const legacy = tx.calldata.length === 2 + 4 + 3; // 1 call, 3 args: [n, to, sel, off, len, total, a, b, c]
      sims.push(legacy ? "legacy" : "modern");
      const revert = mode === "inner" ? INNER_ERR : mode === "route" ? ROUTE_ERR : mode === "refuseAll" || !legacy ? ACCOUNT_ERR : null;
      return [{ transaction_trace: { execute_invocation: revert ? { contract_address: ACCT, revert_reason: revert.split(ACCT).join(tx.sender_address) } : { contract_address: ACCT, events: [], calls: [] } }, fee_estimation: { overall_fee: "0x10" } }];
    }
    if (q.method === "starknet_blockNumber") return 1;
    return null;
  };
  const res = Array.isArray(body) ? body.map((q) => ({ jsonrpc: "2.0", id: q.id, result: one(q) })) : { jsonrpc: "2.0", id: body.id, result: one(body) };
  return new Response(JSON.stringify(res), { status: 200, headers: { "content-type": "application/json" } });
};
const S = await import(${JSON.stringify(WEB + "lib/server/starknet/sim.ts")});
const call = [{ contract_address: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", entry_point: "transfer", calldata: [ACCT, "1", "0"] }];
const out = {};
out.legacyLayout = S.executeCalldataLegacy(call).length;
out.onlyAcct = S.failedInAccountOnly(ACCOUNT_ERR, ACCT);
out.onlyAcctRoute = S.failedInAccountOnly(ROUTE_ERR, ACCT);
out.readable = S.readable(ACCOUNT_ERR);
const a = await S.simulateCalls(ACCT, call); out.a = { ok: a.ok, sims: sims.splice(0) };
const a2 = await S.simulateCalls(ACCT, call); out.a2 = { ok: a2.ok, sims: sims.splice(0) };
mode = "refuseAll";
const b = await S.simulateCalls("0x0123", call); out.b = { ok: b.ok, rejected: !!b.accountRejected, reason: b.revertReason, sims: sims.splice(0) };
mode = "route";
const c = await S.simulateCalls("0x07b851a7f42a4d1f08cf1540e379699371521eb4be70b7c0cdd665ccfffac853", call); out.c = { ok: c.ok, rejected: !!c.accountRejected, reason: c.revertReason, sims: sims.splice(0) };
out.onlyAcctInner = S.failedInAccountOnly(INNER_ERR, ACCT);
mode = "inner";
const d = await S.simulateCalls("0x07b851a7f42a4d1f08cf1540e379699371521eb4be70b7c0cdd665ccfffac854", call); out.d = { ok: d.ok, rejected: !!d.accountRejected, reason: d.revertReason, sims: sims.splice(0) };
console.log(JSON.stringify(out));`;
  const r = JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://rpc.test/" } }).trim().split("\n").at(-1));
  assert.equal(r.legacyLayout, 9);
  assert.equal(r.onlyAcct, true);
  assert.equal(r.onlyAcctRoute, false, "a frame at another contract = a real route revert");
  assert.equal(r.readable, "This trade would fail on chain right now. Try a smaller amount or another token.");
  assert.deepEqual(r.a, { ok: true, sims: ["modern", "legacy"] });
  assert.deepEqual(r.a2, { ok: true, sims: ["legacy"] }, "the account's layout is remembered");
  assert.equal(r.b.ok, false); assert.equal(r.b.rejected, true); assert.deepEqual(r.b.sims, ["modern", "legacy"]);
  assert.equal(r.b.reason, "Your wallet's account version can't be checked here yet. Update or upgrade the account in your wallet app, then try again.");
  assert.deepEqual(r.c.sims, ["modern"], "a route revert is not retried");
  assert.equal(r.c.rejected, false);
  assert.doesNotMatch(r.c.reason, /contract address|class hash|pc=|Transaction execution/);
  // A call failing inside the account (short balance) is the trade failing: no layout retry, no "account version"
  // sentence; the readable inner reason reaches swap.ts, which says "not enough <token> in this wallet".
  assert.equal(r.onlyAcctInner, false);
  assert.deepEqual(r.d, { ok: false, rejected: false, reason: "ERC20: insufficient balance", sims: ["modern"] });
  assert.match(read("lib/server/starknet/swap.ts"), /\/balance\|u256_sub Overflow\|insufficient\/i\.test\(all\) \? `not enough \$\{sell\.symbol\} in this wallet`/);
  // Callers keep blocking on every failed dry run (no fallback); the client translates the sentences.
  const swap = read("lib/server/starknet/swap.ts"), bo = read("lib/server/starknet/bridgeOut.ts"), cv = read("lib/server/starknet/curve.ts"), box = read("components/starknet/SwapBox.tsx");
  assert.doesNotMatch(swap + bo + cv, /accountRejected/, "no caller skips the check");
  assert.equal((bo.match(/if \(sim && !sim\.ok\) \{/g) ?? []).length, 2);
  // the curve keeps x.ok as is; only a max-wallet / max-per-buy revert gets the readable sentence (falls back to the raw reason)
  assert.match(cv, /sim = \{ ok: x\.ok, simulated: true, revertReason: maxWalletRevertText\(x\.revertReason\) \?\? x\.revertReason/);
  assert.match(swap, /if \(!ok\.length\) \{/);
  assert.match(box, /setErr\(userError\(/);
  assert.match(box, /account version can't be checked here yet/);
});
