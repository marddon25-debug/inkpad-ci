// TWAP (owner 2026-11-11 "make a TWAP alongside swap"): the slice schedule, jitter bounds, skip rules, pause / resume,
// and the landed-only rule (a slice counts once, only by a receipt the server read). lib/live/twap.ts is pure.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const T = await import("../lib/live/twap.ts");
const { validateCondition, newCondition, evaluateCondition } = await import("../lib/live/conditionTypes.ts");

const MAKER = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const base = { maker: MAKER, chain: "arc-mainnet", token: TOKEN, symbol: "FOO", side: "buy", kind: "dca", slippageBps: 70 };
const twap = (over = {}, dca = {}, now = 1_000_000, seed = 2) =>
  newCondition({ ...base, amount: "10", ...over, dca: { everyMs: 360_000, rounds: 10, twap: true, ...dca } }, now, seed);

test("plan: a total over N slices across a duration", () => {
  assert.deepEqual(T.twapPlan(100, 10, 3_600_000), { slice: 10, everyMs: 360_000 });
  assert.deepEqual(T.twapPlan(1, 3, 600_000), { slice: 1 / 3, everyMs: 200_000 });
});

test("schedule validation: 2-100 slices, 1 min to 7 d apart, at most 30 days, jitter 0-50%, a sane limit", () => {
  assert.equal(T.validateTwap(360_000, 10), null);
  assert.ok(T.validateTwap(360_000, 1));
  assert.ok(T.validateTwap(360_000, 101));
  assert.ok(T.validateTwap(59_000, 10));
  assert.ok(T.validateTwap(8 * 86_400_000, 2));
  assert.ok(T.validateTwap(86_400_000, 31)); // 31 days
  assert.ok(T.validateTwap(360_000, 10, 51));
  assert.ok(T.validateTwap(360_000, 10, 0, -1));
  // through the order validator: a TWAP takes any interval in range, a plain DCA still only the presets
  assert.equal(validateCondition({ ...base, amount: "10", dca: { everyMs: 360_000, rounds: 10, twap: true } }), null);
  assert.ok(validateCondition({ ...base, amount: "10", dca: { everyMs: 360_000, rounds: 10 } }));
});

test("a placed TWAP is due at once, carries its limit / jitter / start price, and its expiry fits every slice", () => {
  const o = twap({}, { limitPrice: 3, jitterPct: 20 });
  assert.equal(o.dca.nextAt, 1_000_000);
  assert.equal(o.dca.limitPrice, 3);
  assert.equal(o.dca.jitterPct, 20);
  assert.equal(o.dca.startPrice, 2);
  assert.deepEqual(o.dca.fills, []);
  assert.ok(o.expiresAt >= 1_000_000 + 360_000 * 10 * 1.2);
  assert.equal(evaluateCondition(o, 0, 1_000_000).dueRound, true);
});

test("jitter: every next slice within ±jitter of the interval, never sooner than half of it", () => {
  for (const r of [0, 0.25, 0.5, 0.75, 0.9999]) {
    const at = T.nextSliceAt(0, 100_000, 20, () => r);
    assert.ok(at >= 80_000 && at <= 120_000, `${r} → ${at}`);
  }
  assert.equal(T.nextSliceAt(0, 100_000, 0, () => 0.9), 100_000);
  assert.ok(T.nextSliceAt(0, 100_000, 50, () => 0) >= 50_000);
});

test("skip rules: a buy skips above its limit, a sell below; no price = skip (never trade blind past a limit)", () => {
  assert.equal(T.sliceDecision({ side: "buy", dca: { limitPrice: 2 } }, 2.1).run, false);
  assert.equal(T.sliceDecision({ side: "buy", dca: { limitPrice: 2 } }, 1.9).run, true);
  assert.equal(T.sliceDecision({ side: "sell", dca: { limitPrice: 2 } }, 1.9).run, false);
  assert.equal(T.sliceDecision({ side: "sell", dca: { limitPrice: 2 } }, 2.1).run, true);
  assert.equal(T.sliceDecision({ side: "buy", dca: { limitPrice: 2 } }, 0).run, false);
  assert.equal(T.sliceDecision({ side: "buy", dca: {} }, 0).run, true); // no limit: price isn't needed
  const o = twap();
  assert.equal(T.applySkip(o, 0, "Price above your limit.", 1_000_000, () => 0.5), true);
  assert.equal(o.dca.done, 1);
  assert.equal(o.dca.skipped, 1);
  assert.equal(o.dca.skips[0].round, 0);
  assert.equal(T.applySkip(o, 0, "a stale tab", 1_000_001), false); // only the current round can be skipped
});

test("landed only: a fill is recorded once per hash and advances one round; the last round closes the order", () => {
  const o = twap({}, { rounds: 2 });
  assert.deepEqual(T.applyFill(o, { hash: "0xA", tokens: "5", priceUsd: 2 }, 1_000_000, () => 0.5), { ok: true });
  assert.equal(o.dca.done, 1);
  assert.deepEqual(T.applyFill(o, { hash: "0xa", tokens: "5", priceUsd: 2 }, 1_000_100), { ok: true }); // same hash, any case
  assert.equal(o.dca.done, 1);
  assert.equal(o.dca.fills.length, 1);
  T.applyFill(o, { hash: "0xB", tokens: "5", priceUsd: 2.2 }, 1_400_000);
  assert.equal(o.status, "done");
  assert.equal(T.applyFill(o, { hash: "0xC", tokens: "5", priceUsd: 2 }).ok, false); // closed: nothing more counts
  const p = T.twapProgress(o);
  assert.equal(p.filled, 2);
  assert.equal(p.tokens, 10);
  assert.ok(Math.abs(p.avgPrice - 2.1) < 1e-9);
  assert.ok(Math.abs(p.vsStartPct - 5) < 1e-9);
});

test("pause / resume: a paused TWAP is never due; resuming runs the next slice now and keeps the remaining count", () => {
  const o = twap();
  assert.equal(T.applyPause(o, true, 1_000_000), true);
  assert.equal(evaluateCondition(o, 1, 5_000_000).dueRound, false);
  assert.equal(T.applyPause(o, true, 1_000_000), false); // already paused
  assert.equal(T.applyPause(o, false, 9_000_000), true);
  assert.equal(o.dca.nextAt, 9_000_000);
  assert.ok(o.expiresAt >= 9_000_000 + 360_000 * 10);
  assert.equal(evaluateCondition(o, 1, 9_000_000).dueRound, true);
});

test("the server only counts a slice from a receipt it read (success, sent by the maker, the token moved)", () => {
  const src = fs.readFileSync(new URL("../lib/server/live/sliceReceipt.ts", import.meta.url), "utf8");
  assert.match(src, /rc\.status !== "success"/);
  assert.match(src, /getAddress\(tx\.from\) !== me/);
  assert.match(src, /moved <= 0n/);
  const cond = fs.readFileSync(new URL("../lib/server/live/conditions.ts", import.meta.url), "utf8");
  const fill = cond.slice(cond.indexOf("export async function fillSlice"), cond.indexOf("export async function skipSlice"));
  assert.ok(fill.indexOf("checkSliceReceipt") < fill.indexOf("applyFill"), "the receipt is checked before the fill is recorded");
  // and the page never records a slice without a hash
  const client = fs.readFileSync(new URL("../lib/client/conditions.ts", import.meta.url), "utf8");
  assert.match(client, /if \(twap\) \{\n\s+if \(!hash\) return;/);
});

test("slice upkeep (shared by Arc's watcher and ShardWatch for Sui / Starknet): one alert per due round, overdue skipped", () => {
  const o = newCondition({ ...base, amount: "1", dca: { everyMs: 60_000, rounds: 5, twap: true } }, 0, 1);
  let r = T.sliceUpkeep([o], 1_000); // due, not alerted yet
  assert.equal(r.due.length, 1);
  assert.equal(r.changed, true);
  assert.equal(o.dca.alertedRound, 0);
  r = T.sliceUpkeep([o], 2_000); // same round: never a second alert
  assert.equal(r.due.length, 0);
  assert.equal(r.changed, false);
  r = T.sliceUpkeep([o], 6 * 60_000); // past the 5 min late window: skipped, persisted, and the next round is not due yet
  assert.equal(o.dca.done, 1);
  assert.equal(o.dca.skips[0].reason, "Missed: not signed in time.");
  assert.equal(r.changed, true);
  const paused = newCondition({ ...base, amount: "1", dca: { everyMs: 60_000, rounds: 5, twap: true } }, 0, 1);
  paused.dca.paused = true;
  assert.equal(T.sliceUpkeep([paused], 10 * 60_000).changed, false); // a paused TWAP is left alone
  for (const f of ["../lib/server/live/watcher.ts", "../lib/live/shardWatch.ts"]) assert.match(fs.readFileSync(new URL(f, import.meta.url), "utf8"), /sliceUpkeep\(cur, now\)/, f);
});

test("an overdue slice's skip advances one round to a fresh interval (never a burst)", () => {
  // and the late window never fires a burst: one skip advances one round to a fresh interval
  const o = newCondition({ ...base, amount: "1", dca: { everyMs: 60_000, rounds: 5, twap: true } }, 0, 1);
  T.applySkip(o, 0, "missed", 10 * 60_000, () => 0.5);
  assert.equal(o.dca.done, 1);
  assert.ok(o.dca.nextAt >= 10 * 60_000 + 30_000);
});

test("a reload never strands funds: the same signature re-derives the same trading wallet (one address on every EVM chain)", async () => {
  const { instantSecretOf } = await import("../lib/instantKey.ts");
  const { privateKeyToAccount } = await import("viem/accounts");
  const sig = `0x${"5a".repeat(64)}1b`;
  const a = privateKeyToAccount(instantSecretOf(sig)).address;
  const b = privateKeyToAccount(instantSecretOf(sig)).address; // "after a reload": the user signs the same message again
  assert.equal(a, b);
  // the UI says so, offers Withdraw all, and calls out money left when nothing runs
  const ui = fs.readFileSync(new URL("../components/orders/Instant.tsx", import.meta.url), "utf8");
  assert.match(ui, /Same signature, same wallet/);
  assert.match(ui, /Withdraw all to my wallet/);
  assert.match(ui, /Nothing is running, and the trading wallet still holds/);
});

test("a real wallet signing the Instant message twice gets the same trading wallet (deterministic signatures)", async () => {
  const { instantSecretOf, INSTANT_MESSAGE } = await import("../lib/instantKey.ts");
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const user = privateKeyToAccount(generatePrivateKey());
  const s1 = await user.signMessage({ message: INSTANT_MESSAGE });
  const s2 = await user.signMessage({ message: INSTANT_MESSAGE }); // a reload: sign again
  assert.equal(s1, s2);
  assert.equal(privateKeyToAccount(instantSecretOf(s1)).address, privateKeyToAccount(instantSecretOf(s2)).address);
});

test("load speed: the token page's static path (lib/client/conditions → conditionTypes) never pulls the slice engine", () => {
  const ct = fs.readFileSync(new URL("../lib/live/conditionTypes.ts", import.meta.url), "utf8");
  assert.doesNotMatch(ct, /^import \{[^}]*\} from "\.\/twap";/m); // a value import of ./twap (type-only is erased)
  assert.match(ct, /from "\.\/twapRules"/);
  for (const host of ["../components/TradePanel.tsx", "../components/arc/ArcVenueTrade.tsx", "../components/orders/OrderModeBar.tsx"]) {
    const src = fs.readFileSync(new URL(host, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from "@\/lib\/live\/twap"|from "@\/components\/orders\/TwapTicket"/, `${host} must reach TWAP only through LazyTickets`);
  }
});

test("Instant refuses smart-contract wallets but takes plain and EIP-7702 delegated EOAs, and signs twice on first enable", async () => {
  const { instantWalletKind } = await import("../lib/instantKey.ts");
  assert.equal(instantWalletKind("0x"), "eoa");
  assert.equal(instantWalletKind(undefined), "eoa");
  assert.equal(instantWalletKind("0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b"), "7702"); // a 7702 delegation designator (23 bytes)
  assert.equal(instantWalletKind("0x6080604052"), "contract");
  assert.equal(instantWalletKind("0xef0100" + "ab".repeat(30)), "contract"); // not the 23-byte designator
  const src = fs.readFileSync(new URL("../lib/client/instant.ts", import.meta.url), "utf8");
  const open = src.slice(src.indexOf("export async function openInstantWallet"), src.indexOf("export const instantWallet ="));
  assert.match(open, /instantWalletKind\(code\) === "contract"\) throw/);
  assert.equal((open.match(/signMessage\(wagmiConfig/g) || []).length, 2);
  assert.match(open, /again\.toLowerCase\(\) !== signature\.toLowerCase\(\)\) throw/);
});

test("Instant TWAP scope: Arc / Elysium / Base / BSC through their adapters, Robinhood / Monad through the pad path", () => {
  const src = fs.readFileSync(new URL("../lib/client/instant.ts", import.meta.url), "utf8");
  const on = src.match(/INSTANT_TWAP_CHAINS = new Set\(\[([^\]]*)\]\)/)[1];
  for (const c of ["arc-mainnet", "elysium-mainnet", "base-mainnet", "bsc-mainnet", "robinhood", "monad-mainnet"]) assert.ok(on.includes(`"${c}"`), c);
  assert.match(src, /PAD_PATH_CHAINS = new Set\(\["robinhood", "monad-mainnet"\]\)/);
  // the pad path is tradeClient signed by the in-tab key, then the quote cache is refreshed
  assert.match(src, /tradeClient\(o\.chain, o\.token, o\.side, human, \{ slippageBps: o\.slippageBps \|\| 300, guard: localWriteGuard\(/);
  assert.match(src, /invalidateQuoteCache\(o\.token\)/);
  // eligibility there is a read-only quote through the pad, not the KyberSwap probe
  assert.match(src, /if \(PAD_PATH_CHAINS\.has\(chain\)\) \{[\s\S]*?quoteTrade\(chain, token, "buy", "0\.0001", true\)/);
});

test("the connected-wallet trade path is unchanged when no guard is passed (local-key path is opt-in)", () => {
  const ex = fs.readFileSync(new URL("../lib/client/exec.ts", import.meta.url), "utf8");
  assert.match(ex, /const guard = opts\.guard \?\? walletWriteGuard\(cfg\.chainId\);/);
  assert.match(ex, /if \(!opts\.guard && getAccount\(wagmiConfig\)\.chainId !== cfg\.chainId\) await switchChain\(/);
  assert.match(ex, /if \(opts\.guard && opts\.guard\.binding\.chainId !== cfg\.chainId\) throw/);
  const g = fs.readFileSync(new URL("../lib/client/localWriteGuard.ts", import.meta.url), "utf8");
  assert.match(g, /return action\(\{ chainId, account: local as unknown as Address/); // only the write gets the key
});

test("a route-provider refusal (KyberSwap 403 / 429) backs off within the slice's window, then skips as 'route provider busy'", () => {
  const src = fs.readFileSync(new URL("../lib/client/instant.ts", import.meta.url), "utf8");
  const re = new RegExp(src.match(/isRouteBusy = \(note: string\) => \/(.+)\/i\.test/)[1], "i");
  for (const n of ["no route: Forbidden", "route build failed: Forbidden", "HTTP 429", "rate limit exceeded"]) assert.ok(re.test(n), n);
  for (const n of ["execution reverted", "Not enough ETH in the trading wallet", "slippage"]) assert.ok(!re.test(n), n);
  assert.match(src, /Math\.min\(15_000 \* 2 \*\* \(n - 1\), 120_000\)/); // 15 s, 30 s, 60 s, then every 2 min
  const ui = fs.readFileSync(new URL("../components/orders/Instant.tsx", import.meta.url), "utf8");
  assert.ok(ui.indexOf("isRouteBusy(r.note)") < ui.indexOf("sliceFailed(key)"), "a busy route is not counted as a failed try");
  assert.match(ui, /Route provider busy: it refused every try/);
});

test("Sui: a slice counts only from a successful tx sent by the maker that moved the market's coin the right way", async () => {
  const { suiSliceFromTx, sameCoinType } = await import("../lib/server/sui/sliceReceipt.ts");
  const maker = "0x" + "a".repeat(64), coin = "0xabc::tok::TOK";
  const tx = (status, sender, amount, coinType = coin, owner = maker) => ({ sender: { address: sender }, effects: { status, balanceChanges: { nodes: [{ owner: { address: owner }, coinType: { repr: coinType }, amount }] } } });
  assert.equal(suiSliceFromTx(tx("SUCCESS", maker, "5000000"), maker, coin, "buy").ok, true);
  assert.equal(suiSliceFromTx(tx("SUCCESS", maker, "-5000000"), maker, coin, "sell").ok, true);
  assert.equal(suiSliceFromTx(tx("SUCCESS", maker, "-5000000"), maker, coin, "buy").ok, false); // wrong direction
  assert.equal(suiSliceFromTx(tx("FAILURE", maker, "5000000"), maker, coin, "buy").ok, false);
  assert.equal(suiSliceFromTx(tx("SUCCESS", "0x" + "b".repeat(64), "5000000"), maker, coin, "buy").ok, false); // not the maker
  assert.equal(suiSliceFromTx(tx("SUCCESS", maker, "5000000", "0xdef::x::X"), maker, coin, "buy").ok, false); // another coin
  assert.equal(suiSliceFromTx(null, maker, coin, "buy").retry, true); // not indexed yet: retry
  assert.ok(sameCoinType("0x2::sui::SUI", "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"));
});

test("Starknet: a slice counts only from a SUCCEEDED invoke by the maker whose Transfer moved the token (both layouts)", async () => {
  const { snSliceFromReceipt } = await import("../lib/server/starknet/sliceReceipt.ts");
  const { selector } = await import("../lib/server/starknet/rpc.ts");
  const T = "0x" + BigInt(selector("Transfer")).toString(16);
  const me = "0x1234", tok = "0xabc", other = "0x9999";
  const newLayout = (from, to, lo) => ({ from_address: tok, keys: [T, from, to], data: [lo, "0x0"] });
  const oldLayout = (from, to, lo) => ({ from_address: tok, keys: [T], data: [from, to, lo, "0x0"] });
  const rc = (events, status = "SUCCEEDED") => ({ execution_status: status, events });
  assert.equal(snSliceFromReceipt(rc([newLayout(other, me, "0x64")]), { sender_address: me }, me, tok, "buy").ok, true);
  assert.equal(snSliceFromReceipt(rc([oldLayout(me, other, "0x64")]), { sender_address: me }, me, tok, "sell").ok, true);
  assert.equal(snSliceFromReceipt(rc([newLayout(other, me, "0x64")], "REVERTED"), { sender_address: me }, me, tok, "buy").ok, false);
  assert.equal(snSliceFromReceipt(rc([newLayout(other, me, "0x64")]), { sender_address: other }, me, tok, "buy").ok, false); // not the maker
  assert.equal(snSliceFromReceipt(rc([{ ...newLayout(other, me, "0x64"), from_address: "0xdef" }]), { sender_address: me }, me, tok, "buy").ok, false); // another token
  assert.equal(snSliceFromReceipt(null, null, me, tok, "buy").retry, true);
  const r = snSliceFromReceipt(rc([newLayout(other, me, "0x64"), newLayout(other, me, "0x10")]), { sender_address: me }, me, tok, "buy");
  assert.equal(r.raw, 0x74n);
});

test("Instant on the KyberSwap chains: offered only for a token with a real route, and a 'route not found' slice is skipped once", () => {
  const src = fs.readFileSync(new URL("../lib/client/instant.ts", import.meta.url), "utf8");
  const re = new RegExp(src.match(/isNoRoute = \(note: string\) => \/(.+)\/i\.test/)[1], "i");
  assert.ok(re.test("no route: route not found"));
  assert.ok(re.test("route not found"));
  assert.ok(!re.test("no route: Forbidden"), "a rate-limited probe is busy, not routeless");
  assert.ok(!re.test("no route: Too many requests"));
  assert.match(src, /const buy = await one\(NATIVE, token/); // both directions probed
  assert.match(src, /const sell = await one\(token, NATIVE/);
  assert.match(src, /if \(sell !== "busy"\) routeChecked\.set/); // a busy answer is never cached
  const ui = fs.readFileSync(new URL("../components/orders/Instant.tsx", import.meta.url), "utf8");
  assert.match(ui, /const route = await instantRouteCheck\(chain, token, t\.decimals\)/);
  assert.match(ui, /Instant can&rsquo;t trade this token on this chain/);
  assert.ok(ui.indexOf("isNoRoute(r.note)") < ui.indexOf("sliceFailed(key)"), "no-route skips at once, not after a retry");
});
