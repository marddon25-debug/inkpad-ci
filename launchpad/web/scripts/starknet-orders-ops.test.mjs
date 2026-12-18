// Starknet orders: cancel / cancel all / edit / OCO groups / partial take-profits / fire-time size / states
// (lib/starknet/orderOps.ts), and the watcher on an in-memory KV with two machines: a cancelled order never fires,
// an edited one fires once at its new price, an OCO stop-loss takes its take-profits with it.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const X = await import("../lib/starknet/orderOps.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");
const { snKey, SN_WATCH_KEYS: K, snWatchEntry } = await import("../lib/starknet/conditions.ts");
const { ShardWatch } = await import("../lib/live/shardWatch.ts");
const { fakeStore } = await import("./cond-fake-store.mjs");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const MAKER = snKey("0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5");
const TOKEN = snKey("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
const OTHER = snKey("0x" + "7".repeat(63));
const base = { maker: MAKER, chain: "starknet", token: TOKEN, symbol: "FOO", amount: "100", slippageBps: 300 };
const mk = (extra, at = 1_000) => newCondition({ ...base, ...extra }, at);
const E = snWatchEntry(MAKER);

function machine(store, name, clock, priceFn) {
  const view = store.machine(name);
  const alerts = [];
  const w = new ShardWatch(view, { ...K, now: clock, price: async (_c, t) => priceFn(t), alert: (o) => alerts.push(o) });
  return { w, view, alerts };
}
/** What the server's writeWallet does: one CAS on the wallet blob, then the watcher's mirror. */
async function write(m, apply) {
  let after = null;
  const r = await m.view.mutate(K.walletKey(E), () => [], (cur) => { after = null; const out = apply(cur); if (out.next) after = out.next; return out; });
  if (after) await m.w.changed(E, after);
  return r;
}

// ── pure rules ──────────────────────────────────────────────────────────────────────────────────────────────
test("cancel / cancel all: armed and fired orders close, already-closed ones are left alone; one token or all", () => {
  const a = mk({ side: "sell", kind: "stop", limitPrice: 1 }), b = mk({ side: "buy", kind: "limit", limitPrice: 0.5 }), c = mk({ side: "sell", kind: "stop", limitPrice: 1, token: OTHER });
  b.status = "triggered";
  const done = mk({ side: "sell", kind: "stop", limitPrice: 1 }); done.status = "done";
  const all = [a, b, c, done];
  assert.deepEqual(X.opCancelAll(all, 5, TOKEN).sort(), [a.id, b.id].sort());
  assert.equal(c.status, "armed");
  assert.equal(done.status, "done");
  assert.equal(a.cancelReason, "Cancelled by you.");
  assert.deepEqual(X.opCancelAll(all, 6), [c.id]);
  assert.equal(X.opCancel(all, a.id, 7), null, "a cancelled order can't be cancelled again");
});

test("OCO: the stop-loss filling cancels every take-profit; a take-profit filling keeps the ladder and the SL until the last TP", () => {
  const leg = (role, kind, p, pct) => Object.assign(mk({ side: "sell", kind, limitPrice: p }), { groupId: "g1", role, sizePct: pct });
  // SL fills first
  let tp1 = leg("tp", "limit", 2, 50), tp2 = leg("tp", "limit", 3, 50), sl = leg("sl", "stop", 0.8, 100);
  let book = [tp1, tp2, sl];
  let r = X.opConsume(book, sl.id, 10, { txHash: "0xabc", filled: "100" });
  assert.deepEqual(r.cancelled.sort(), [tp1.id, tp2.id].sort());
  assert.equal(sl.status, "done"); assert.equal(sl.txHash, "0xabc");
  assert.ok([tp1, tp2].every((o) => o.status === "cancelled" && /OCO/.test(o.cancelReason)));
  // partial take-profits: 50% at TP1 leaves TP2 + SL armed; TP2 filling cancels the SL
  tp1 = leg("tp", "limit", 2, 50); tp2 = leg("tp", "limit", 3, 50); sl = leg("sl", "stop", 0.8, 100);
  book = [tp1, tp2, sl];
  r = X.opConsume(book, tp1.id, 10, { txHash: "0x1", filled: "50" });
  assert.deepEqual(r.cancelled, []);
  assert.equal(tp2.status, "armed"); assert.equal(sl.status, "armed");
  r = X.opConsume(book, tp2.id, 11, { txHash: "0x2", filled: "25" });
  assert.deepEqual(r.cancelled, [sl.id]);
  assert.equal(sl.status, "cancelled");
  // a lone order (no group) never touches anything else
  const lone = mk({ side: "sell", kind: "stop", limitPrice: 1 }), other = mk({ side: "sell", kind: "limit", limitPrice: 9 });
  assert.deepEqual(X.opConsume([lone, other], lone.id, 12).cancelled, []);
  assert.equal(other.status, "armed");
});

test("a stop-loss that fires with nothing left to sell fails with the reason and closes its group", () => {
  const tp = Object.assign(mk({ side: "sell", kind: "limit", limitPrice: 2 }), { groupId: "g", role: "tp", sizePct: 100 });
  const sl = Object.assign(mk({ side: "sell", kind: "stop", limitPrice: 1 }), { groupId: "g", role: "sl", sizePct: 100 });
  const r = X.opFail([tp, sl], sl.id, 5, "Nothing left to sell.");
  assert.deepEqual(r.cancelled, [tp.id]);
  assert.deepEqual(X.snOrderState(sl), { label: "Failed", detail: "Nothing left to sell.", tone: "bad" });
});

test("edit = cancel + re-place in one write: the old order is cancelled, the new one keeps the OCO leg; a fired order can't be edited", () => {
  const tp = Object.assign(mk({ side: "sell", kind: "limit", limitPrice: 2 }), { groupId: "g", role: "tp", sizePct: 50 });
  const book = [tp];
  const next = mk({ side: "sell", kind: "limit", limitPrice: 2.5 }, 2_000);
  assert.equal(X.opReplace(book, tp.id, next, 3), next);
  assert.equal(tp.status, "cancelled"); assert.match(tp.cancelReason, /Edited/);
  assert.equal(next.groupId, "g"); assert.equal(next.role, "tp");
  const fired = mk({ side: "sell", kind: "stop", limitPrice: 1 }); fired.status = "triggered";
  assert.equal(X.opReplace([fired], fired.id, mk({ side: "sell", kind: "stop", limitPrice: 0.9 }), 4), null);
  assert.equal(X.opReplace([next], next.id, mk({ side: "sell", kind: "stop", limitPrice: 1, token: OTHER }), 4), null, "never onto another token");
});

test("group validation: legs are sells on one token, TP sizes ≤ 100%, one SL, every TP above the SL", () => {
  const tp = (p, pct) => ({ ...base, side: "sell", kind: "limit", role: "tp", limitPrice: p, sizePct: pct });
  const sl = (p, pct = 100) => ({ ...base, side: "sell", kind: "stop", role: "sl", limitPrice: p, sizePct: pct });
  assert.equal(X.validateSnGroup([tp(2, 50), tp(3, 50), sl(1)]), null);
  assert.match(X.validateSnGroup([tp(2, 60), tp(3, 50), sl(1)]), /110%/);
  // several stop-losses are a ladder too (2026-12-14): their shares are capped at 100% like the take-profits
  assert.equal(X.validateSnGroup([tp(2, 50), sl(1, 50), sl(0.5, 50)]), null);
  assert.match(X.validateSnGroup([tp(2, 50), sl(1), sl(0.5)]), /Stop-loss sizes add up to 200%/);
  assert.match(X.validateSnGroup([tp(0.9, 50), sl(1)]), /above the stop-loss/);
  assert.match(X.validateSnGroup([{ ...tp(2, 50), token: OTHER }, sl(1)]), /same token/);
  assert.match(X.validateSnGroup([{ ...tp(2, 50), side: "buy" }]), /sells/);
  assert.match(X.validateSnGroup([]), /Add a take-profit/);
  assert.equal(X.validateSnSize({ side: "sell", sizePct: 25 }), null);
  assert.match(X.validateSnSize({ side: "buy", sizePct: 25 }), /sells/);
  assert.match(X.validateSnSize({ side: "sell", sizePct: 120 }), /1% to 100%/);
});

test("fire-time size: never more than held, a % re-reads the balance, a buy keeps the gas reserve, a sell needs gas", () => {
  const D = 6, e = 10n ** 18n;
  const p = (tok, strk) => ({ tokenRaw: tok * 10n ** BigInt(D), strkRaw: strk, decimals: D, reserveRaw: e / 2n, gasRaw: (15n * e) / 100n });
  // exact sell of 100 with only 60 held: sells 60, "partial"
  let s = X.snFireSize({ side: "sell", amount: "100" }, p(60n, e));
  assert.deepEqual([s.ok, s.amount, s.partial], [true, "60", true]);
  // 50% of the position NOW (the position grew from 100 to 300 since placing): 150, not partial
  s = X.snFireSize({ side: "sell", amount: "50", sizePct: 50 }, p(300n, e));
  assert.deepEqual([s.ok, s.amount, s.partial], [true, "150", false]);
  // 33.33% rounds down (never over)
  s = X.snFireSize({ side: "sell", amount: "1", sizePct: 33.33 }, { ...p(0n, e), tokenRaw: 1000n });
  assert.equal(s.raw, 333n);
  // nothing held / no STRK for gas
  assert.match(X.snFireSize({ side: "sell", amount: "1" }, p(0n, e)).reason, /Nothing left/);
  assert.match(X.snFireSize({ side: "sell", amount: "1" }, p(5n, e / 10n)).reason, /gas/);
  // buy 10 STRK holding 3: spends 2.5 (0.5 kept), partial; holding 0.4: refused
  s = X.snFireSize({ side: "buy", amount: "10" }, p(0n, 3n * e));
  assert.deepEqual([s.ok, s.amount, s.partial], [true, "2.5", true]);
  assert.match(X.snFireSize({ side: "buy", amount: "10" }, p(0n, (4n * e) / 10n)).reason, /keeps 0.5 STRK/);
  assert.equal(X.toRaw("1.2345678", 6), 1_234_567n);
  assert.equal(X.fromRaw(1_234_500n, 6), "1.2345");
});

test("states a person reads: Active, Triggered, Filled with tx, Partly filled, Cancelled, Failed (expired too)", () => {
  const o = mk({ side: "sell", kind: "stop", limitPrice: 1 });
  assert.equal(X.snOrderState(o).label, "Active");
  o.status = "triggered"; o.reason = "Stop-loss hit.";
  assert.deepEqual([X.snOrderState(o).label, X.snOrderState(o).detail], ["Triggered", "Stop-loss hit."]);
  Object.assign(o, { status: "done", filled: "100", txHash: "0x1" });
  assert.equal(X.snOrderState(o).label, "Filled");
  o.filled = "60";
  assert.deepEqual([X.snOrderState(o).label, X.snOrderState(o).detail], ["Partly filled", "60 of 100"]);
  const c = mk({ side: "buy", kind: "limit", limitPrice: 1 }); X.opCancel([c], c.id, 2);
  assert.equal(X.snOrderState(c).label, "Cancelled");
  const ex = mk({ side: "buy", kind: "limit", limitPrice: 1 }); ex.status = "expired";
  assert.deepEqual([X.snOrderState(ex).label, X.snOrderState(ex).detail], ["Failed", "Expired before it fired."]);
  const tw = newCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 60_000, rounds: 4, twap: true } }, 1_000, 1);
  tw.dca.fills.push({ hash: "0x1" });
  assert.equal(X.snOrderState(tw).label, "Partly filled");
  tw.status = "done";
  assert.deepEqual([X.snOrderState(tw).label, X.snOrderState(tw).detail], ["Partly filled", "1/4 slices"]);
});

// ── the watcher (lib/live/shardWatch.ts) with the server's write path, two machines ──────────────────────────
test("placed → cancelled → price crosses → NO fire (on the machine that cancelled AND on one that never heard)", async () => {
  for (let round = 0; round < 10; round++) {
    let T = Date.now();
    const clock = () => T;
    const store = fakeStore({ now: clock });
    let px = 2;
    const price = () => ({ price: px, mcap: px * 1e9 });
    const A = machine(store, "A", clock, price), B = machine(store, "B", clock, price);
    const stop = mk({ side: "sell", kind: "stop", limitPrice: 1 }, T), lim = mk({ side: "sell", kind: "limit", limitPrice: 3 }, T);
    await write(A, (cur) => ({ next: [...cur, stop, lim], result: null }));
    await A.w.tick(); await A.w.settle(); await B.w.tick(); await B.w.settle();
    assert.equal(B.w.book.armed, 2, "B watches both");
    await write(A, (cur) => ({ next: X.opCancel(cur, stop.id, T) ? cur : undefined, result: null }));
    assert.equal(A.w.book.armed, 1, "gone from A's watcher with the same write");
    px = 0.5; // crosses the cancelled stop (sell ≤ 1)
    T += 250;
    const [ra, rb] = await Promise.all([A.w.tick(), B.w.tick()]);
    assert.equal(ra.triggered + rb.triggered, 0, `round ${round}: nothing fired`);
    assert.equal(A.alerts.length + B.alerts.length, 0, "no push");
    const blob = store.get(K.walletKey(E));
    assert.equal(blob.find((o) => o.id === stop.id).status, "cancelled");
    assert.equal(blob.find((o) => o.id === lim.id).status, "armed", "the other order is untouched");
    T += 60_000;
    await Promise.all([A.w.tick(), B.w.tick()]);
    assert.equal(store.get(K.walletKey(E)).find((o) => o.id === stop.id).status, "cancelled", "still cancelled a minute later");
  }
});

test("cancel all and edit through the watcher: nothing cancelled fires; an edited order fires once, at its new price only", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  let px = 2;
  const A = machine(store, "A", clock, () => ({ price: px, mcap: px * 1e9 }));
  const a = mk({ side: "sell", kind: "stop", limitPrice: 1.5 }, T), b = mk({ side: "buy", kind: "limit", limitPrice: 1.8 }, T), keep = mk({ side: "sell", kind: "stop", limitPrice: 1.5, token: OTHER }, T);
  await write(A, (cur) => ({ next: [...cur, a, b, keep], result: null }));
  await A.w.tick(); await A.w.settle();
  const ids = await write(A, (cur) => { const ids = X.opCancelAll(cur, T, TOKEN); return ids.length ? { next: cur, result: ids } : { result: [] }; });
  assert.equal(ids.length, 2);
  // edit the other token's stop from 1.5 to 0.9
  const moved = mk({ side: "sell", kind: "stop", limitPrice: 0.9, token: OTHER }, T);
  await write(A, (cur) => (X.opReplace(cur, keep.id, moved, T) ? { next: cur, result: moved } : { result: null }));
  px = 1.2; // crosses a, b and the OLD price of keep, not the new 0.9
  T += 250;
  assert.equal((await A.w.tick()).triggered, 0);
  px = 0.85;
  T += 250;
  assert.equal((await A.w.tick()).triggered, 1);
  assert.deepEqual(A.alerts.map((o) => o.id), [moved.id]);
});

test("OCO through the watcher: TP1 + TP2 + SL; the SL fires and is consumed, the take-profits never fire after", async () => {
  let T = Date.now();
  const clock = () => T;
  const store = fakeStore({ now: clock });
  let px = 1;
  const A = machine(store, "A", clock, () => ({ price: px, mcap: px * 1e9 }));
  const leg = (role, kind, p, pct) => Object.assign(mk({ side: "sell", kind, limitPrice: p }, T), { groupId: "g", role, sizePct: pct });
  const tp1 = leg("tp", "limit", 1.5, 50), tp2 = leg("tp", "limit", 2, 50), sl = leg("sl", "stop", 0.8, 100);
  await write(A, (cur) => ({ next: [...cur, tp1, tp2, sl], result: null }));
  await A.w.tick(); await A.w.settle();
  px = 0.7; T += 250;
  assert.equal((await A.w.tick()).triggered, 1);
  // the page sells, then consumes with the tx: the TPs are cancelled in the same write
  const r = await write(A, (cur) => { const x = X.opConsume(cur, sl.id, T, { txHash: "0xfeed", filled: "100" }); return x ? { next: cur, result: x } : { result: null }; });
  assert.equal(r.cancelled.length, 2);
  px = 3; T += 250; // way above both take-profits
  assert.equal((await A.w.tick()).triggered, 0);
  assert.deepEqual(store.get(K.walletKey(E)).map((o) => o.status), ["cancelled", "cancelled", "done"]);
});

// ── wiring ──────────────────────────────────────────────────────────────────────────────────────────────────
test("wiring: the API, the server write path, the list in both places, the chart's × / drag-off cancel", () => {
  const route = read("app/api/starknet/conditions/route.ts");
  for (const a of ["cancelAll", "placeGroup", "replace", "fail"]) assert.match(route, new RegExp(`b\\.action === "${a}"`));
  const srv = read("lib/server/starknet/conditions.ts");
  assert.match(srv, /if \(after\.v\) await watch\(\)\.changed\(entryOf\(maker\), after\.v\);/, "every write updates the watcher's mirror");
  assert.match(srv, /checkSnSliceReceipt\(fill\.hash/, "a fill's amount comes from the receipt");
  const card = read("components/starknet/orders/SnOrdersCard.tsx");
  assert.match(card, /snFireSize\(x, \{ tokenRaw:/, "size re-checked at fire time");
  assert.match(card, /updateSnOrder\(conn, address, x\.id, "consume", tx\)/);
  assert.match(card, /placeSnGroup\(conn, address, legs\)/);
  assert.match(card, /useChartLinesPublisher\(token, "sn-orders", chartLines, onLineMove, onLineCancel\)/);
  assert.match(card, /cancel: true/);
  assert.match(read("components/starknet/Portfolio.tsx"), /<SnOpenOrders \/>/);
  assert.match(read("app/(site)/starknet/curve/[token]/page.tsx"), /route=\{d\.curve\.migrated \? "swap" : "curve"\} collapsible(?: buyNotice=\{[^\n]*\})? \/>/); // buyNotice: the v4 max-wallet line on a buy ticket
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /data-orders-count>\{orderCount\}/);
  const chart = read("components/PriceChart.tsx");
  assert.match(chart, /if \(d\.cancel\) onLineCancelRef\.current\?\.\(d\.id\);/, "dropped off the chart cancels");
  assert.match(chart, /data-line-cancel=\{x\.id\}/);
  for (const p of ["app/(site)/starknet/curve/[token]/page.tsx", "app/(site)/terminal/[address]/page.tsx"]) assert.match(read(p), /onLineCancel=\{orderLines\.cancel\}/);
});
