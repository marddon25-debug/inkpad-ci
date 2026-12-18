// STARKPad advanced orders: the 2026-12-10 review's reproduced bugs, kept as regression tests (lib/starknet/orderOps.ts,
// lib/live/conditionWatch.ts, lib/live/shardWatch.ts, components/starknet/orders/*). Each test failed before its fix.
//   1  a take-profit ladder sells exactly its ladder (50/50 sold 50% + 25%, then the OCO cancelled the stop-loss)
//   2  a sub-$0.000001 trigger is written as a plain decimal and read back as the same number (no "1.6042e-7" -> 1.60427)
//   3  a fired order expires at its deadline (watcher pass, time sweep, page); a fired limit executes only inside its limit
//   4  an executed order's mark keeps its tx, so a revert / reload can undo it
//   6  the optimistic tape row waits for the success receipt
//   7  the page's own check never fires a market-cap order on an unread market cap (mcap 0)
//   8  editing keeps the original deadline
//   9  "50K" is 50,000, and a limit / stop ticket gets the same price guard as the TP / SL legs
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const X = await import("../lib/starknet/orderOps.ts");
const C = await import("../lib/live/conditionTypes.ts");
const W = await import("../lib/live/conditionWatch.ts");
const F = await import("../lib/format.ts");
const { snKey, SN_WATCH_KEYS: K, snWatchEntry } = await import("../lib/starknet/conditions.ts");
const { ShardWatch } = await import("../lib/live/shardWatch.ts");
const { fakeStore } = await import("./cond-fake-store.mjs");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const card = read("components/starknet/orders/SnOrdersCard.tsx");
const execBody = card.slice(card.indexOf("async function execute("), card.indexOf("async function cancel("));

const MAKER = snKey("0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5");
const TOKEN = snKey("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
const base = { maker: MAKER, chain: "starknet", token: TOKEN, symbol: "X", amount: "1", slippageBps: 300 };
const ONE = 10n ** 18n;
const P = { strkRaw: 10n * ONE, decimals: 18, reserveRaw: ONE / 2n, gasRaw: ONE / 10n };
const leg = (id, role, kind, sizePct, limitPrice) => ({ ...base, id, side: "sell", kind, status: "armed", createdAt: 0, updatedAt: 0, expiresAt: 9e15, trigger: kind === "stop" ? "below" : "above", limitPrice, sizePct, role, groupId: "g1" });

/** Fire each TP in order the way SnOrdersCard.execute does: the size on the LIVE balance (with the group), then consume. */
function ladder(pcts) {
  const orders = [...pcts.map((p, i) => leg(`tp${i}`, "tp", "limit", p, 2 + i)), leg("sl", "sl", "stop", 100, 0.5)];
  let bal = 1000n * ONE;
  const sold = [];
  for (let i = 0; i < pcts.length; i++) {
    const fs = X.snFireSize(orders[i], { ...P, tokenRaw: bal, ladder: orders });
    sold.push(Number(fs.raw) / 1e18);
    bal -= fs.raw;
    X.opConsume(orders, `tp${i}`, 1 + i);
  }
  return { sold, left: Number(bal) / 1e18, sl: orders.find((o) => o.id === "sl") };
}

test("1 TP ladder: each take-profit sells exactly its share of the position (50/50, 33/33/34, 25x4, 40/30)", () => {
  for (const pcts of [[50, 50], [33, 33, 34], [25, 25, 25, 25], [40, 30]]) {
    const r = ladder(pcts);
    pcts.forEach((p, i) => assert.ok(Math.abs(r.sold[i] - p * 10) < 1e-3, `${pcts}: TP${i + 1} sold ${r.sold[i]}, the ladder says ${p * 10}`));
    const want = 1000 - pcts.reduce((s, p) => s + p, 0) * 10;
    assert.ok(Math.abs(r.left - want) < 1e-3, `${pcts}: ${r.left} left, want ${want}`);
  }
  // the default 2-step split no longer leaves 25% unsold once the last TP cancels the stop-loss (OCO)
  const r = ladder([50, 50]);
  assert.equal(r.sl.status, "cancelled");
  assert.ok(r.left < 1e-9, String(r.left));
  // the live share itself: a leg's % of what the group's take-profits had not sold yet
  const g = [leg("a", "tp", "limit", 50, 2), leg("b", "tp", "limit", 50, 3), leg("s", "sl", "stop", 100, 1)];
  assert.equal(X.tpLivePct(g[1], g), 50, "nothing filled yet: its own %");
  g[0].status = "done";
  assert.equal(X.tpLivePct(g[1], g), 100, "after 50% filled: all of the rest");
  assert.equal(X.tpLivePct(g[2], g), 100, "a stop-loss keeps its own % of what is held");
  assert.equal(X.tpLivePct({ ...leg("c", "tp", "limit", 40, 2), groupId: undefined }, g), 40, "no group: its own %");
  // a % with decimals is sized to 1e-6 %, never above the balance
  assert.equal(X.snFireSize({ side: "sell", amount: "1", sizePct: 33.33 }, { ...P, tokenRaw: 1000n }).raw, 333n);
  // the card sizes with the wallet's orders
  assert.match(card, /snFireSize\(x, \{ tokenRaw: [^}]*ladder: \[\.\.\.o\.open, \.\.\.o\.history\]/);
});

test("2 / 9 order inputs: one strict parser (exponents kept, K / M / B read, junk refused); fields written without exponents", () => {
  const p = X.parseOrderNum;
  assert.equal(p("1.6042e-7"), 1.6042e-7);
  assert.equal(p("9.9e-8"), 9.9e-8);
  assert.equal(p("9.872E-8"), 9.872e-8);
  assert.equal(p("0.00000016042"), 1.6042e-7);
  assert.equal(p("50K"), 50_000);
  assert.equal(p("1.1m"), 1_100_000);
  assert.equal(p("2B"), 2e9);
  assert.equal(p("$1,250"), 1250);
  assert.equal(p(" 12 "), 12);
  assert.equal(p(".5"), 0.5);
  for (const bad of ["", ".", "abc", "1.2.3", "5K5", "--1", "1e", "-5", "50KB", "0x10", "1/2", "12%"]) assert.ok(Number.isNaN(p(bad)), JSON.stringify(bad));
  // a % move takes a sign, a % field a trailing "%"
  assert.equal(p("-20", { signed: true }), -20);
  assert.equal(p("+15%", { signed: true, pct: true }), 15);
  assert.equal(p("−20", { signed: true }), -20);
  assert.equal(p("12%", { pct: true }), 12);
  assert.ok(Number.isNaN(p("2-0", { signed: true })));
  assert.ok(Number.isNaN(p("-5", { pct: true })), "a sign only where asked");
  // the field writer: a sub-1e-6 price is never written in exponent form, and it reads back as the same number
  const show = (v) => F.toInputDecimal(v, 5);
  assert.equal(show(1.234e-7 * 1.3), "0.00000016042");
  assert.equal(p(show(1.234e-7 * 1.3)), 1.6042e-7);
  assert.equal(show(9.9e-8), "0.000000099");
  assert.equal(p(show(9.9e-8)), 9.9e-8);
  // wiring: no field read through a strip-the-letters Number(), the writer is toInputDecimal, every ticket's trigger guarded
  const list = read("components/starknet/orders/SnOrderList.tsx");
  for (const [f, s] of [["SnOrdersCard", card], ["SnOrderList", list]]) {
    assert.doesNotMatch(s, /Number\(String\([a-z]\)\.replace\(\/\[\^\\d\.-?\]\/g, ""\)\)|Number\([a-z]\.replace\(\/\[\^\\d\.-?\]\/g, ""\)\)/, f);
    assert.match(s, /parseOrderNum\(/, f);
  }
  assert.doesNotMatch(card, /String\(Number\(v\.toPrecision\(5\)\)\)/);
  assert.match(card, /toInputDecimal\(v, 5\)/);
  const place = card.slice(card.indexOf("async function place("), card.indexOf("async function execute("));
  assert.match(place, /guardLine\(guardOf\(\{ side: effSide, kind \}\)/, "limit and stop tickets: the same guard as the TP / SL legs");
  assert.match(place, /Number\.isNaN\(/, "an unreadable number is refused with a message, never sent as null");
});

test("3 a fired (triggered) order expires at its deadline: the watcher pass, and the page stops offering it", () => {
  const o = C.newCondition({ ...base, side: "buy", kind: "limit", amount: "10", limitPrice: 1, durationMs: 3_600_000 }, 0);
  const orders = [o];
  W.tickWallet(orders, () => ({ price: 0.99, mcap: 0 }), 1_000);
  assert.equal(o.status, "triggered");
  assert.equal(W.tickWallet(orders, () => ({ price: 5, mcap: 0 }), 3_599_999).expired, 0, "still inside its hour");
  assert.equal(X.snFiredLive(o, 3_599_999), true);
  assert.equal(X.snFiredLive(o, 3_600_000), false, "the page drops it at the deadline");
  const r = W.tickWallet(orders, () => undefined, 3_600_000);
  assert.deepEqual([r.expired, r.changed, o.status], [1, true, "expired"]);
  assert.match(read("lib/client/starknetConditions.ts"), /snFiredLive\(o, now\)/);
});

test("3 the watcher's time sweep expires a fired order with no price read, and publishes it", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const E = snWatchEntry(MAKER);
  const o = C.newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 1, durationMs: 3_600_000 }, T);
  store.set(K.walletKey(E), [o]);
  store.set(K.legacyIndexKey, [MAKER]);
  const published = [];
  const w = new ShardWatch(store.machine("A"), { ...K, now: clock, price: async () => ({ price: 0.5, mcap: 5e8 }), publishOrder: (x) => published.push(x) });
  await w.tick(); await w.settle();
  T += 250;
  await w.tick();
  assert.equal(store.get(K.walletKey(E))[0].status, "triggered");
  T += 3_600_000;
  const r = await w.tick();
  assert.equal(store.get(K.walletKey(E))[0].status, "expired");
  assert.equal(r.expired, 1);
  assert.ok(published.some((x) => x.id === o.id && x.status === "expired"), "the page hears it");
});

test("3 a fired limit order executes only inside its limit (slippage included); a stop is a market order once hit", () => {
  const buy = { kind: "limit", side: "buy", limitPrice: 1, slippageBps: 300 };
  assert.equal(X.snLimitMiss(buy, { priceUsd: 0.99, mcapUsd: 0 }), null);
  assert.equal(X.snLimitMiss(buy, { priceUsd: 1.02, mcapUsd: 0 }), null, "inside the 3% slippage");
  assert.deepEqual(X.snLimitMiss(buy, { priceUsd: 5, mcapUsd: 0 }), { now: 5, bound: 1.03, basis: "price" }, "5x the limit: refused");
  const sell = { kind: "limit", side: "sell", limitPrice: 2, slippageBps: 100, role: "tp" };
  assert.equal(X.snLimitMiss(sell, { priceUsd: 1.99, mcapUsd: 0 }), null);
  assert.deepEqual(X.snLimitMiss(sell, { priceUsd: 1.9, mcapUsd: 0 }), { now: 1.9, bound: 1.98, basis: "price" });
  const cap = { kind: "limit", side: "sell", basis: "mcap", limitPrice: 1e6, slippageBps: 300 };
  assert.deepEqual(X.snLimitMiss(cap, { priceUsd: 1, mcapUsd: 0 }), { now: 0, bound: 970_000, basis: "mcap" }, "market cap unread: refused");
  assert.equal(X.snLimitMiss(cap, { priceUsd: 1, mcapUsd: 1.2e6 }), null);
  assert.equal(X.snLimitMiss({ kind: "stop", side: "sell", limitPrice: 1, slippageBps: 300 }, { priceUsd: 0.2, mcapUsd: 0 }), null);
  assert.equal(X.snLimitMiss(buy, null).now, 0, "no price read: refused");
  // the card checks it before anything is quoted or sent
  const at = execBody.indexOf("snLimitMiss(");
  assert.ok(at > 0 && at < execBody.indexOf('postJson("/api/starknet/'), "checked before the quote");
});

test("4 executed-order marks keep their tx; a revert unmarks; a reload settles stored txs; the timeout path settles too", () => {
  assert.deepEqual(X.readExecMarks('["a","b"]'), [{ id: "a", tx: "" }, { id: "b", tx: "" }], "the old id-only list still reads");
  assert.deepEqual(X.readExecMarks(null), []);
  assert.deepEqual(X.readExecMarks("not json"), []);
  assert.deepEqual(X.readExecMarks('[{"id":"a","tx":"0x1"},5,{"id":""}]'), [{ id: "a", tx: "0x1" }]);
  let m = X.addExecMark([], "a", "0x1");
  m = X.addExecMark(m, "b", "0x2");
  m = X.addExecMark(m, "a", "0x3");
  assert.deepEqual(m, [{ id: "b", tx: "0x2" }, { id: "a", tx: "0x3" }]);
  assert.deepEqual(X.dropExecMark(m, "b"), [{ id: "a", tx: "0x3" }]);
  let big = [];
  for (let i = 0; i < 250; i++) big = X.addExecMark(big, `o${i}`, `0x${i}`);
  assert.equal(big.length, 200);
  assert.equal(big[0].id, "o50");
  // the card: marked with the tx, unmarked (state AND storage) on a revert, the stored txs checked on load
  assert.match(execBody, /markExecuted\(x\.id, tx\)/);
  const rev = execBody.slice(execBody.indexOf('r.state === "reverted"'));
  assert.match(rev.slice(0, 300), /unmarkExecuted\(x\.id\)/);
  const to = execBody.slice(execBody.indexOf('r.state === "timeout"'));
  assert.match(to.slice(0, 300), /void settleMark\(x\.id, tx\)/, "a pending trade closes its order when it lands");
  assert.match(card, /readExecMarks\(localStorage\.getItem\(EXEC_KEY\)\)/);
  const settle = card.slice(card.indexOf("async function settleMark("), card.indexOf("async function execute("));
  assert.match(settle, /r\.state === "reverted"\) unmarkExecuted\(id\)/);
  assert.match(settle, /updateSnOrder\(conn, address, id, "consume", tx\)/);
});

test("6 the optimistic tape row waits for the success receipt (never a row for a trade that reverts)", () => {
  const post = execBody.indexOf("postOptimisticTrades(");
  assert.ok(post > execBody.indexOf('r.state === "reverted"') && post > execBody.indexOf('r.state === "timeout"'), "after the receipt checks");
  assert.ok(post > execBody.indexOf("await waitStarknetTx(tx)"));
  assert.doesNotMatch(execBody, /dropOptimisticTx/, "nothing to take back");
});

test("7 the page's own check never fires a market-cap order on an unread market cap; price orders are unaffected", () => {
  const cap = C.newCondition({ ...base, side: "sell", kind: "stop", basis: "mcap", limitPrice: 5e8, durationMs: 86_400_000 }, 0);
  const q = { priceUsd: 0.001, mcapUsd: 0 };
  assert.deepEqual(X.snLocalFired([cap], () => q, 1), {});
  assert.deepEqual(Object.keys(X.snLocalFired([cap], () => ({ priceUsd: 0.0004, mcapUsd: 4e8 }), 1)), [cap.id]);
  const px = C.newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 0.002, durationMs: 86_400_000 }, 0);
  assert.deepEqual(Object.keys(X.snLocalFired([px], () => q, 1)), [px.id]);
  assert.deepEqual(X.snLocalFired([px], () => null, 1), {}, "no print: nothing");
  assert.match(read("lib/client/starknetConditions.ts"), /snLocalFired\(openRef\.current, \(t\) => quotes\[snKey\(t\)\], now\)/);
});

test("8 editing keeps the order's original deadline (2 h left stays 2 h, every edit)", () => {
  const now = 10_000_000;
  const old = C.newCondition({ ...base, side: "sell", kind: "limit", limitPrice: 2, durationMs: 86_400_000 }, now - 22 * 3_600_000);
  const next = C.newCondition({ ...base, side: "sell", kind: "limit", limitPrice: 2.5, durationMs: 86_400_000 }, now);
  assert.equal(X.opReplace([old], old.id, next, now), next);
  assert.equal(next.expiresAt, old.expiresAt);
  assert.equal(next.expiresAt - now, 2 * 3_600_000);
});
