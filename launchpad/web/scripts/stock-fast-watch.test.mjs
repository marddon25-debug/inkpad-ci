// STARKPad stocks fast lane: the watchdog module (design S v2 section 8). The first test is rule 8.0: nothing a
// stranger can cause pauses the escrow, kills the lane or even turns fast quotes off.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { M, USD, E18, T0 } from "./stock-fast-mock.mjs";
const WD = M.watch, K = M.store.K;
const job = (p) => ({ id: "0x1", side: "buy", ticker: "SPY", escrow: "0xe", state: "FILLED", userOutcome: "filled", landed: true, fillTx: "0xf1", deadline: Math.floor(T0 / 1000) + 100, updatedAt: T0, minOut: "100", ...p });
function world(over = {}) {
  const store = M.store.memoryFastStore();
  const w = {
    t: T0, store, paused: 0, refunds: [],
    ticker: { ticker: "SPY", supply: 100n * E18, backing: 100n * E18, inTransit: 0n, escrowTokens: 5n * E18, openTokens: 5n * E18, atRest6: 0n, room: { available: 50n * E18, availableSale: 50n * E18, paused: false }, maxSaleTokens: E18 },
    usdc: { balance: 1_000n * USD, open: 900n * USD, fees: 100n * USD }, fills: [], lanes: { rhsn: true, snrh: true }, digest: "d1", allow: [], jobs: [], ledger: [],
    beat: { at: T0, by: "a", leader: true, killed: null, snUsdc6: String(1_500n * USD), rhUsdg6: String(1_500n * USD), strkRaw: String(600n * E18), ethWei: String(3n * 10n ** 16n), buysOff: false, sellsOff: false, buysInFlight: 0, buysByTicker: {}, sellsUnreleased: 0, sellsByTicker: {} },
    ...over,
  };
  w.io = {
    now: () => w.t, store,
    tickers: async () => (w.ticker ? [w.ticker] : null), escrowUsdc: async () => w.usdc, fills: async () => w.fills, lanes: async () => w.lanes, configDigest: async () => w.digest,
    allowances: async () => w.allow, jobs: async () => w.jobs, ledger: async () => w.ledger,
    pauseEscrow: async () => { w.paused++; return "0xpause"; }, refund: async (e, id) => { w.refunds.push(id); return "0xrefund"; },
  };
  w.pass = async (state = WD.emptyFastWatchState()) => { if (w.beat) await store.set(K.beat, { ...w.beat, at: w.beat.at === T0 ? w.t : w.beat.at }); return WD.fastWatchPass(w.io, state); };
  return w;
}
const clean = (r) => r.kill === null && r.row.fastOff === null && !r.row.buysOff && !r.row.sellsOff && r.row.tickersOff.length === 0 && r.actions.length === 0;

test("RULE 8.0: no stranger-controllable input pauses, kills or switches anything off", async () => {
  const strangerMoves = {
    "tokens donated to the escrow": (w) => { w.usdc.balance += 1_000_000n * USD; w.ticker.escrowTokens += 1_000n * E18; },
    "stock donated to the collateral router (backing above supply)": (w) => { w.ticker.backing += 1_000n * E18; },
    "USDC and USDG sent to the solver's hot addresses": (w) => { w.beat.snUsdc6 = String(900_000n * USD); w.beat.rhUsdg6 = String(900_000n * USD); },
    "gas tokens sent to the solver": (w) => { w.beat.strkRaw = String(10n ** 30n); w.beat.ethWei = String(10n ** 30n); },
    "stock dusted onto the desk": (w) => { w.ticker.atRest6 = 999n * USD; },
    "orders this lane never quoted, left to rot": (w) => { w.jobs = Array.from({ length: 50 }, (_, i) => job({ id: `0x${i + 9}`, state: "IGNORED", userOutcome: "pending", landed: false, fillTx: undefined, deadline: 1 })); },
    "a quoted order the user lets expire": (w) => { w.jobs = [job({ state: "LAPSING", userOutcome: "pending", landed: false, fillTx: undefined, deadline: 1 })]; },
  };
  for (const [name, move] of Object.entries(strangerMoves)) {
    const w = world(); move(w);
    let state = WD.emptyFastWatchState(), r;
    for (let i = 0; i < 12; i++) { r = await w.pass(state); state = r.state; w.t += 60_000; }
    assert.equal(r.kill, null, `${name}: no kill`);
    assert.equal((await w.store.get(K.kill)).v, null, `${name}: the kill row stays empty`);
    assert.equal(w.paused, 0, `${name}: the escrow is not paused`);
    assert.deepEqual([r.row.fastOff, r.row.buysOff, r.row.sellsOff, r.row.tickersOff], [null, false, false, []], `${name}: fast quotes stay on`);
    assert.equal(r.actions.some((a) => a.type === "pause_escrow"), false, name);
  }
  const w = world(); w.jobs = [job({ state: "LAPSING", userOutcome: "pending", landed: false, fillTx: undefined, deadline: 1 })];
  assert.deepEqual((await w.pass()).actions.map((a) => [a.type, a.done]), [["refund", true]], "an expired quoted order is refunded (the user is the only payee), nothing more");
  const src = readFileSync(new URL("../lib/server/starknet/stockFastWatch.ts", import.meta.url), "utf8");
  assert.equal(/clearKill/.test(src), false, "the watchdog can set the kill switch, never clear it");
});
test("a quiet cycle writes the row the quote API needs and nothing else", async () => {
  const w = world(), r = await w.pass();
  assert.ok(clean(r));
  assert.deepEqual([(await w.store.get(K.watch)).v.at, r.alarms, r.unread], [T0, [], []]);
});
test("W1 backing: a shortfall confirmed over 12 s turns that ticker off; one reading does not", async () => {
  const w = world(); w.ticker.supply = 101n * E18;
  const a = await w.pass();
  assert.deepEqual(a.row.tickersOff, [], "first sight: not yet");
  w.t += 13_000;
  const b = await w.pass(a.state);
  assert.deepEqual([b.row.tickersOff, b.alarms.some((x) => x.key === "fast:backing:SPY" && x.level === "page"), b.kill], [["SPY"], true, null]);
  w.ticker.supply = 100n * E18;
  assert.deepEqual((await w.pass(b.state)).row.tickersOff, [], "healed: back on");
  assert.equal(WD.backingShort({ supply: null, backing: 1n, inTransit: 0n }), null);
  assert.equal(WD.backingShort({ supply: 10n, backing: 7n, inTransit: 3n }), 0n, "in transit counts as backing");
});
test("unknown inputs never pause or kill: after 8 cycles in a row fast quotes go off, and come back with the reads", async () => {
  const w = world(); w.ticker = null;
  let state = WD.emptyFastWatchState(), r;
  for (let i = 0; i < 7; i++) { r = await w.pass(state); state = r.state; assert.equal(r.row.fastOff, null, `cycle ${i + 1}`); }
  r = await w.pass(state);
  assert.match(r.row.fastOff, /can't read/);
  assert.deepEqual([r.kill, w.paused], [null, 0]);
  w.ticker = world().ticker;
  assert.equal((await w.pass(r.state)).row.fastOff, null);
});
test("W4 escrow shortfall: off, a page, and the pause action; W3 three unexplained fills in an hour: kill", async () => {
  const w = world(); w.usdc.balance = 999n * USD;
  const r = await w.pass();
  assert.deepEqual([r.row.fastOff, r.actions.map((a) => [a.type, a.done]), w.paused], ["escrow USDC shortfall", [["pause_escrow", true]], 1]);
  const t = world(); t.ticker.escrowTokens = 4n * E18;
  assert.equal((await t.pass()).row.fastOff, "escrow token shortfall");
  const noSender = world(); noSender.usdc.balance = 0n; delete noSender.io.pauseEscrow;
  assert.deepEqual((await noSender.pass()).actions.map((a) => a.done), [false], "without a sender the action is reported, not executed");
  const m = world(); m.jobs = [job({})];
  m.fills = [{ id: "0x1", side: "buy", delivered: 200n, minOut: 100n, tx: "0xf1", onChain: true }, ...["0xa", "0xb", "0xc"].map((id) => ({ id, side: "buy", delivered: 200n, minOut: 100n, tx: `0xt${id}`, onChain: true }))];
  const k = await m.pass();
  assert.match(k.kill, /journal can't explain/);
  assert.deepEqual([(await m.store.get(K.kill)).v.by, WD.fillMismatches(m.fills, m.jobs).length], ["watchdog", 3]);
  const two = world(); two.jobs = [job({})]; two.fills = m.fills.slice(0, 3);
  assert.equal((await two.pass()).kill, null, "two is an alarm, not a kill");
});
test("W10 buys delivering exactly the minimum, W16 a landed fill gone from the chain, W17 an undelivered lock", async () => {
  const w = world(); w.jobs = Array.from({ length: 10 }, (_, i) => job({ id: `0x${i + 1}`, fillTx: `0xf${i}` }));
  w.fills = w.jobs.map((j, i) => ({ id: j.id, side: "buy", delivered: i < 8 ? 1_000_000n : 1_010_000n, minOut: 1_000_000n, tx: j.fillTx, onChain: true }));
  assert.match((await w.pass()).kill, /signed minimum/);
  assert.deepEqual(WD.atMinimumCount(w.fills), { n: 8, of: 10 });
  w.fills[7].delivered = 1_010_000n;
  const w2 = world(); w2.jobs = w.jobs; w2.fills = w.fills;
  assert.equal((await w2.pass()).kill, null, "7 of 10 is not the pattern");
  const g = world(); g.jobs = [job({})]; g.fills = [{ id: "0x1", side: "buy", delivered: 200n, minOut: 100n, tx: "0xf1", onChain: false }];
  const r = await g.pass();
  assert.deepEqual([r.row.fastOff, r.kill], ["a landed fill is no longer on chain", null]);
  const l = world(); l.jobs = [job({ state: "LOCKED", userOutcome: "pending", landed: false, updatedAt: T0 - 121_000 })];
  assert.ok((await l.pass()).alarms.some((a) => a.key === "fast:lock" && a.level === "page"));
});
test("W7 validators, W14 gas, W15 the solver's heartbeat, W12 config drift, W8 an unexplained float drop", async () => {
  const v = world(); v.lanes = { rhsn: true, snrh: false };
  assert.deepEqual([(await v.pass()).row.buysOff, (await v.pass()).row.sellsOff], [false, true]);
  const v2 = world(); v2.lanes = { rhsn: false, snrh: true };
  assert.deepEqual([(await v2.pass()).row.buysOff, (await v2.pass()).row.sellsOff], [true, true], "a sale needs both lanes");
  const g = world(); g.beat.strkRaw = String(50n * E18);
  const gr = await g.pass();
  assert.deepEqual([gr.row.buysOff, gr.row.sellsOff, gr.alarms.some((a) => a.key === "gas:STRK")], [true, false, true]);
  const s = world(); s.beat = { ...s.beat, at: T0 - 61_000 };
  const sr = await s.pass();
  assert.deepEqual([sr.row.fastOff, sr.kill], ["the solver's heartbeat is silent", null]);
  const none = world(); none.beat = null;
  assert.equal((await none.pass()).row.fastOff, "the solver's heartbeat is silent");
  const c = world(), c1 = await c.pass(); c.digest = "d2";
  assert.equal((await c.pass(c1.state)).row.fastOff, "the escrow's or the desk's configuration changed");
  const d = world(), d1 = await d.pass(); d.t += 600_000; d.beat.rhUsdg6 = String(1_440n * USD);
  assert.match((await d.pass(d1.state)).kill, /float fell more than \$50/);
  const e = world(), e1 = await e.pass(); e.t += 600_000; e.beat.rhUsdg6 = String(1_440n * USD); e.ledger = [{ at: e.t - 1_000, id: "0x1", kind: "buy_lock", usdc6: "0", usdg6: String(-60n * USD), result6: "0" }];
  assert.equal((await e.pass(e1.state)).kill, null, "a drop the ledger explains is a purchase");
});
test("the kill switch: set once with its first reason, cleared only by the owner's call", async () => {
  const s = M.store.memoryFastStore();
  await M.store.setKill(s, "first", "solver", 1); await M.store.setKill(s, "second", "watchdog", 2);
  assert.deepEqual((await M.store.readKill(s)).v, { reason: "first", at: 1, by: "solver" });
  await M.store.clearKillByOwner(s);
  assert.equal((await M.store.readKill(s)).v, null);
  for (const f of ["stockFastSolver.ts", "stockFastWatch.ts", "stockFastWorker.ts", "stockFastQuote.ts", "stockFastLive.ts", "stockFastFloat.ts"]) assert.equal(/clearKillByOwner/.test(readFileSync(new URL(`../lib/server/starknet/${f}`, import.meta.url), "utf8")), false, `${f} never clears the switch`);
  assert.match(readFileSync(new URL("./stock-fast-solver.mjs", import.meta.url), "utf8"), /--resume[\s\S]*clearKillByOwner/);
});
