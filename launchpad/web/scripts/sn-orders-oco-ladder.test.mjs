// STARKPad TP / SL groups: a take-profit ladder under 100% keeps its stop-loss (lib/starknet/orderOps.ts ocoSiblings /
// opConsume / ocoNeedsBalance, lib/server/starknet/conditions.ts updateSnCondition). Before the fix, the last TP of a
// 40 / 30 ladder cancelled the SL and left the last 30% of the position with no stop-loss.
//   - the SL is cancelled only once the position is fully exited: the filled TPs summed to 100%, or nothing is left
//   - otherwise it stays armed and sells exactly what remains when it fires
//   - an SL that fires first sells what remains and cancels the open TPs (unchanged)
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const X = await import("../lib/starknet/orderOps.ts");
const { snKey, SN_WATCH_KEYS: K, snWatchEntry } = await import("../lib/starknet/conditions.ts");
const { ShardWatch } = await import("../lib/live/shardWatch.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");
const { fakeStore } = await import("./cond-fake-store.mjs");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const MAKER = snKey("0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5");
const TOKEN = snKey("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
const base = { maker: MAKER, chain: "starknet", token: TOKEN, symbol: "X", amount: "1", slippageBps: 300 };
const ONE = 10n ** 18n;
const P = { strkRaw: 10n * ONE, decimals: 18, reserveRaw: ONE / 2n, gasRaw: ONE / 10n };
const leg = (id, role, kind, sizePct, limitPrice) => ({ ...base, id, side: "sell", kind, status: "armed", createdAt: 0, updatedAt: 0, expiresAt: 9e15, trigger: kind === "stop" ? "below" : "above", limitPrice, ...(sizePct != null ? { sizePct } : {}), role, groupId: "g1" });
const book = (pcts, slPct = 100) => [...pcts.map((p, i) => leg(`tp${i}`, "tp", "limit", p, 2 + i)), leg("sl", "sl", "stop", slPct, 0.5)];
const byId = (orders, id) => orders.find((o) => o.id === id);

/** Fire the given legs in order the way SnOrdersCard.execute does: size on the LIVE balance with the group, sell,
 *  then consume (with `left` = what the server would read back, when asked). Returns what each sold and what is left. */
function run(orders, ids, bal, { left = false } = {}) {
  const sold = [];
  const cancelled = [];
  for (const id of ids) {
    const o = byId(orders, id);
    assert.ok(o.status === "armed", `${id} is ${o.status}, not armed`);
    const fs = X.snFireSize(o, { ...P, tokenRaw: bal, ladder: orders });
    assert.ok(fs.ok, `${id}: ${fs.reason}`);
    assert.ok(fs.raw <= bal, `${id} sold ${fs.raw}, more than the ${bal} held`);
    sold.push(fs.raw);
    bal -= fs.raw;
    const r = X.opConsume(orders, id, 10 + sold.length, left ? { left: bal } : {});
    cancelled.push(...r.cancelled);
  }
  return { sold, bal, cancelled };
}

test("40 / 30 ladder: after both take-profits fill, the stop-loss is still armed and sells exactly the remaining 30%", () => {
  for (const withLeft of [false, true]) {
    const g = book([40, 30]);
    const r = run(g, ["tp0", "tp1"], 1000n * ONE, { left: withLeft });
    assert.deepEqual(r.sold, [400n * ONE, 300n * ONE], "TP1 40%, TP2 30% of the position");
    assert.equal(r.bal, 300n * ONE);
    assert.deepEqual(r.cancelled, [], "nothing cancelled: 30% is still held");
    assert.equal(byId(g, "sl").status, "armed", `the SL stays armed (left ${withLeft ? "read" : "unknown"})`);
    // the SL fires later: it sells exactly what remains (all of it), never more
    const fs = X.snFireSize(byId(g, "sl"), { ...P, tokenRaw: r.bal, ladder: g });
    assert.equal(fs.raw, 300n * ONE);
    assert.equal(fs.partial, false);
    const c = X.opConsume(g, "sl", 20);
    assert.deepEqual(c.cancelled, [], "no TP left to cancel");
    assert.deepEqual(g.map((o) => o.status), ["done", "done", "done"]);
  }
  // the consume path asks for the balance exactly here: the last TP of a ladder under 100%, with an SL armed
  const g = book([40, 30]);
  assert.equal(X.ocoNeedsBalance(g, "tp0"), false, "TP2 still open");
  run(g, ["tp0"], 1000n * ONE);
  assert.equal(X.ocoNeedsBalance(g, "tp1"), true);
  assert.equal(X.ocoNeedsBalance(g, "sl"), false, "an SL never asks");
  assert.equal(X.tpSoldPct(g, "g1"), 40);
  assert.equal(X.tpSoldPct(g, "g1", byId(g, "tp1")), 70);
});

test("50 / 50, 25 x 4 and 33 / 33 / 34 ladders: the stop-loss is cancelled after the last take-profit, not before", () => {
  for (const pcts of [[50, 50], [25, 25, 25, 25], [33, 33, 34], [33.33, 33.33, 33.34], [100]]) {
    const g = book(pcts);
    const ids = pcts.map((_, i) => `tp${i}`);
    const r = run(g, ids.slice(0, -1), 1000n * ONE);
    assert.equal(byId(g, "sl").status, "armed", `${pcts}: SL armed while a TP is open`);
    assert.equal(X.ocoNeedsBalance(g, ids.at(-1)), false, `${pcts}: the ladder sums to 100%: no balance read`);
    const last = run(g, ids.slice(-1), r.bal);
    assert.deepEqual(last.cancelled, ["sl"], `${pcts}: the last TP cancels the SL`);
    assert.equal(byId(g, "sl").status, "cancelled");
    assert.equal(byId(g, "sl").cancelReason, "Last take-profit filled (OCO).");
    assert.ok(last.bal <= BigInt(pcts.length), `${pcts}: ${last.bal} raw left (at most 1 raw unit per leg of rounding)`);
  }
});

test("nothing left to sell: the last take-profit that emptied the wallet cancels the stop-loss; unknown keeps it", () => {
  // exact-amount take-profits (no % size): only the balance can tell the position is gone
  const mkG = () => [Object.assign(leg("tp0", "tp", "limit", undefined, 2), { amount: "600" }), Object.assign(leg("tp1", "tp", "limit", undefined, 3), { amount: "600" }), leg("sl", "sl", "stop", 100, 0.5)];
  let g = mkG();
  let r = run(g, ["tp0", "tp1"], 1000n * ONE, { left: true });
  assert.equal(r.bal, 0n, "TP2 sold the last 400 (never more than held)");
  assert.deepEqual(r.cancelled, ["sl"]);
  assert.equal(byId(g, "sl").cancelReason, "Position closed (OCO).");
  g = mkG();
  r = run(g, ["tp0", "tp1"], 1000n * ONE);
  assert.equal(byId(g, "sl").status, "armed", "balance unknown: the SL stays (it fails with 'Nothing left to sell' if it fires)");
  // something left: the SL stays, whatever the ladder
  g = mkG();
  r = run(g, ["tp0", "tp1"], 2000n * ONE, { left: true });
  assert.equal(r.bal, 800n * ONE);
  assert.equal(byId(g, "sl").status, "armed");
  // an SL that then fires on an empty wallet fails and closes the group (unchanged)
  g = book([40, 30]);
  run(g, ["tp0", "tp1"], 1000n * ONE);
  const fs = X.snFireSize(byId(g, "sl"), { ...P, tokenRaw: 0n, ladder: g });
  assert.equal(fs.ok, false);
  assert.equal(fs.reason, "Nothing left to sell.");
  X.opFail(g, "sl", 30, fs.reason);
  assert.equal(X.snOrderState(byId(g, "sl")).label, "Failed");
});

test("a take-profit cancelled by you: the rest of the ladder fills, the stop-loss stays for what it never sold", () => {
  const g = book([50, 50]);
  X.opCancel(g, "tp1", 5);
  const r = run(g, ["tp0"], 1000n * ONE, { left: true });
  assert.equal(r.bal, 500n * ONE);
  assert.equal(byId(g, "sl").status, "armed", "only 50% was sold");
  assert.equal(X.snFireSize(byId(g, "sl"), { ...P, tokenRaw: r.bal, ladder: g }).raw, 500n * ONE);
});

test("the stop-loss fires first: it sells what remains and the open take-profits are cancelled", () => {
  // before any TP
  let g = book([40, 30]);
  let r = run(g, ["sl"], 1000n * ONE);
  assert.deepEqual(r.sold, [1000n * ONE], "all of the position");
  assert.deepEqual(r.cancelled.sort(), ["tp0", "tp1"]);
  assert.ok(["tp0", "tp1"].every((id) => byId(g, id).cancelReason === "Stop-loss filled (OCO)."));
  // after TP1: the SL sells the 60% left, TP2 is cancelled
  g = book([40, 30]);
  r = run(g, ["tp0", "sl"], 1000n * ONE);
  assert.deepEqual(r.sold, [400n * ONE, 600n * ONE]);
  assert.equal(r.bal, 0n);
  assert.deepEqual(r.cancelled, ["tp1"]);
  assert.equal(byId(g, "tp1").status, "cancelled");
});

test("sizes: each leg sells its share of what is left, rounded down, never more than held; the legs add up to the position", () => {
  for (const start of [1001n, 999_999_999_999_999_999n, 7n * ONE + 3n, 1000n * ONE]) {
    const g = book([40, 30]);
    const r = run(g, ["tp0", "tp1"], start);
    assert.equal(r.sold[0], (start * 40_000_000n) / 100_000_000n, `${start}: TP1 = 40% rounded down`);
    assert.equal(r.sold[1], (start - r.sold[0]) * 50_000_000n / 100_000_000n, `${start}: TP2 = half of what TP1 left, rounded down`);
    const sl = X.snFireSize(byId(g, "sl"), { ...P, tokenRaw: r.bal, ladder: g });
    assert.equal(sl.raw, r.bal, `${start}: the SL sells exactly what remains`);
    assert.equal(r.sold[0] + r.sold[1] + sl.raw, start, `${start}: nothing lost, nothing oversold`);
  }
  // a dust balance: the TP has nothing to sell and fails; it never sells more than held
  assert.equal(X.snFireSize(leg("t", "tp", "limit", 40, 2), { ...P, tokenRaw: 1n }).reason, "Nothing left to sell.");
  // an exact amount bigger than the balance sells the balance (Partly filled)
  const e = X.snFireSize(Object.assign(leg("t", "tp", "limit", undefined, 2), { amount: "5" }), { ...P, tokenRaw: 3n * ONE });
  assert.equal(e.raw, 3n * ONE);
  assert.equal(e.partial, true);
});

test("chart drag readout: an open take-profit line is sized the way it will execute (TP2 after TP1 = 50% of what is held)", () => {
  const g = book([40, 30]);
  assert.equal(X.snSellPctNow(byId(g, "tp1"), g, 1000), 30, "nothing filled yet: its own 30%");
  const r = run(g, ["tp0"], 1000n * ONE);
  const held = Number(r.bal) / 1e18; // 600 left
  const pct = X.snSellPctNow(byId(g, "tp1"), g, held);
  assert.equal(pct, 50, "TP2 after TP1 filled: 50% of the 600 held, not its original 30%");
  // the readout's tokens match what snFireSize then sells
  const fs = X.snFireSize(byId(g, "tp1"), { ...P, tokenRaw: r.bal, ladder: g });
  assert.equal((held * pct) / 100, Number(fs.raw) / 1e18);
  assert.equal(X.snSellPctNow(byId(g, "sl"), g, held), 100, "the stop-loss: its own % of what is held");
  // 25 x 4 after two fills: TP3 = 50% of the half left, TP4 then all of it
  const q = book([25, 25, 25, 25]);
  run(q, ["tp0", "tp1"], 1000n * ONE);
  assert.equal(X.snSellPctNow(byId(q, "tp2"), q, 500), 50);
  run(q, ["tp2"], 500n * ONE);
  assert.equal(X.snSellPctNow(byId(q, "tp3"), q, 250), 100);
  // an exact amount: its share of what is held (at most 100); nothing held = unknown; a buy has no position readout
  const ex = Object.assign(leg("e", "tp", "limit", undefined, 2), { groupId: undefined, amount: "300" });
  assert.equal(X.snSellPctNow(ex, [], 600), 50);
  assert.equal(X.snSellPctNow(ex, [], 200), 100);
  assert.equal(X.snSellPctNow(ex, [], 0), undefined);
  assert.equal(X.snSellPctNow({ ...ex, side: "buy" }, [], 600), undefined);
  // the card's open-order lines use it with the wallet's orders (open and closed)
  const card = read("components/starknet/orders/SnOrdersCard.tsx");
  assert.match(card, /const ladder = \[\.\.\.o\.open, \.\.\.o\.history\];/);
  assert.match(card, /pos: posOf\(snSellPctNow\(x, ladder, held\)\)/);
  assert.doesNotMatch(card, /posOf\(x\.sizePct \?\?/, "no longer the original % of the position");
});

// ── through the watcher (lib/live/shardWatch.ts) on an in-memory KV ──────────────────────────────────────────
test("watcher: 40 / 30 ladder fills, then the price falls through the stop-loss: the SL fires (it was cancelled before)", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  const E = snWatchEntry(MAKER);
  let px = 1;
  const view = store.machine("A");
  const alerts = [];
  const w = new ShardWatch(view, { ...K, now: clock, price: async () => ({ price: px, mcap: px * 1e9 }), alert: (o) => alerts.push(o) });
  const write = async (apply) => {
    let after = null;
    const r = await view.mutate(K.walletKey(E), () => [], (cur) => { after = null; const out = apply(cur); if (out.next) after = out.next; return out; });
    if (after) await w.changed(E, after);
    return r;
  };
  const mk = (role, kind, p, pct) => Object.assign(newCondition({ ...base, side: "sell", kind, limitPrice: p }, T), { groupId: "g", role, sizePct: pct });
  const tp1 = mk("tp", "limit", 1.5, 40), tp2 = mk("tp", "limit", 2, 30), sl = mk("sl", "stop", 0.8, 100);
  await write((cur) => ({ next: [...cur, tp1, tp2, sl], result: null }));
  await w.tick(); await w.settle();
  for (const [p, o] of [[1.6, tp1], [2.1, tp2]]) {
    px = p; T += 250;
    assert.equal((await w.tick()).triggered, 1, `TP at ${p} fires`);
    const r = await write((cur) => { const x = X.opConsume(cur, o.id, T, { txHash: "0x1", left: 1n }); return x ? { next: cur, result: x } : { result: null }; });
    assert.deepEqual(r.cancelled, []);
  }
  px = 0.7; T += 250;
  assert.equal((await w.tick()).triggered, 1, "the SL still protects the last 30%");
  await w.settle();
  assert.equal(alerts.at(-1).id, sl.id);
  assert.equal(store.get(K.walletKey(E)).find((o) => o.id === sl.id).status, "triggered");
});

test("wiring: the server reads the balance only for the last take-profit of a ladder under 100%, then passes it on", () => {
  const srv = read("lib/server/starknet/conditions.ts");
  assert.match(srv, /ocoNeedsBalance\(book, id\)/);
  assert.match(srv, /snCall\(tok, "balance_of", \[snKey\(maker\)\]\)/);
  assert.match(srv, /opConsume\(cur, id, now, \{ txHash: fill\.hash, filled, left \}\)/);
  // the page tells the person the stop-loss stays on for the rest
  const card = read("components/starknet/orders/SnOrdersCard.tsx");
  assert.match(card, /If they add up to less than 100%, it stays on for the rest\./);
});
