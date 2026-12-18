// STARKPad stocks fast lane: the solver's state machine and its process loop, on in-memory chains
// (scripts/stock-fast-mock.mjs). The end-to-end paths (buy, sell, decline, refund, crashes, races) are the simulator's
// (scripts/stock-fast-sim.test.mjs); this file pins the single rules.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { makeWorld, M, ENV, ADDR, DONE, USD, E18 } from "./stock-fast-mock.mjs";
const S = M.solver, WK = M.worker, A = M.abi, F = M.fast;
const hist = (j) => j.history.map((h) => h.state);

test("the intent is persisted BEFORE every send", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  const seen = [];
  for (const fn of ["rhBuyAndLock", "snSend"]) { const real = io[fn]; io[fn] = async (...a) => { const j = await W.job(r.id); seen.push({ fn, state: j.state, intent: j.intent?.action, tx: j.intent?.tx }); return real(...a); }; }
  await W.run(io, r.id, DONE);
  assert.deepEqual(seen.map((x) => [x.fn, x.state, x.intent, x.tx]), [["rhBuyAndLock", "RH_SENT", "buyAndLock", undefined], ["snSend", "FILL_SENT", "fill_buy", undefined]]);
});
test("a tampered or foreign quote record is ignored, never declined", async () => {
  for (const tamper of [(q) => ({ ...q, hmac: "00".repeat(32) }), (q) => ({ ...q, order: { ...q.order, minOut: "1" } }), () => null]) {
    const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), key = M.store.K.quote(r.quote.quoteId);
    const rec = (await W.store.get(key)).v, t = tamper(rec);
    if (t) await W.store.set(key, t); else W.store.rows.delete(key);
    const j = await W.run(W.io("a"), r.id, DONE, { max: 20 });
    assert.deepEqual([j.state, W.counts.sendsTried], ["IGNORED", 0]);
  }
});
test("the store unread: the order waits (nothing sent), and an alarm is raised", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  await S.solverPass(io, ENV);
  const real = io.store.get; io.store.get = async (k) => (k.startsWith("snf:quote") ? { v: null, read: false } : real(k));
  const j0 = await W.job(r.id); j0.state = "SEEN"; await W.store.set(M.store.K.job(r.id), j0);
  await S.solverPass(io, ENV);
  assert.equal((await W.job(r.id)).state, "SEEN");
  assert.ok(W.alarms.some((a) => a.key === "fast:store"));
});
test("declines at admission: fee changed, stage, lane off, late, size; each refunds through the escrow", async () => {
  const cases = [
    ["fee_changed", (W) => { W.sn.feeBps = 25; }, true],
    ["stage", (W) => { W.stageOk = false; }],
    ["lane_off", (W) => { W.flags.buysOff = true; }],
    ["validators", (W) => { W.lanes.rhsn = false; }],
    ["late", (W) => { W.advance(70_000); }],
    ["no_route", (W) => { W.kyberOk = false; }],
    ["reference_unavailable", (W) => { W.refOk = false; }],
    ["quote_expired", (W) => { W.advance(0); }, false, true],
  ];
  for (const [reason, setup, beforeOpen, lateOpen] of cases) {
    const W = await makeWorld(), u0 = W.bal(ADDR.usdc, ADDR.user);
    await W.publish();
    const a = await M.quote.fastQuote(W.quoteDeps(`d-${reason}`), { side: "buy", ticker: "SPY", user: ADDR.user, amount: String(50n * USD) });
    if (beforeOpen) setup(W);
    if (lateOpen) W.advance(40_000); // opened after the quote's 30 s validity (the escrow still accepts it: its deadline is ahead)
    const o = W.userOpen(F.orderOf({ ...a.quote, order: { ...a.quote.order, maxFeeBps: 50 } }, "0x77"));
    if (!beforeOpen) setup(W);
    const j = await W.run(W.io("a"), o.id, DONE, { max: 60 });
    assert.deepEqual([j.state, j.declineReason, W.counts.buyAndLock, W.bal(ADDR.usdc, ADDR.user) === u0], ["DECLINED", reason, 0, true], reason);
  }
});
test("the hourly decline cap: past it, orders expire and are refunded instead", async () => {
  const W = await makeWorld(), io = W.io("a");
  await W.store.set(M.store.K.declines, Array.from({ length: 30 }, () => W.t));
  const r = await W.quoteAndOpen("buy", 50n * USD), u0 = W.bal(ADDR.usdc, ADDR.user) + 50n * USD;
  W.kyberOk = false;
  const j = await W.run(io, r.id, DONE, { max: 700 });
  assert.deepEqual([j.state, W.counts.decline, W.counts.refund, W.bal(ADDR.usdc, ADDR.user)], ["REFUNDED", 0, 1, u0]);
  assert.ok(hist(j).includes("LAPSING"));
});
test("a declined quoted order counts against its address (three close the lane to it)", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD);
  W.kyberOk = false;
  await W.run(W.io("a"), r.id, DONE);
  assert.equal((await W.store.get(M.store.K.rl(ADDR.user))).v.d.length, 1);
});
test("never a decline while the desk's purchase flag can't be read as false", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  await S.solverPass(io, ENV); // the purchase is sent
  const j = await W.job(r.id); j.state = "DECLINING"; j.declineReason = "killed"; await W.store.set(M.store.K.job(r.id), j);
  W.rhReadFails = true;
  for (let i = 0; i < 5; i++) { await S.solverPass(io, ENV); W.advance(300); }
  assert.equal(W.counts.decline, 0, "flag unreadable: no decline");
  W.rhReadFails = false;
  const end = await W.run(io, r.id, DONE);
  assert.deepEqual([end.state, W.counts.decline, W.counts.fill_buy], ["FILLED", 0, 1], "flag true: the order is completed");
});
test("a buy too close to its deadline is not filled: the user is refunded and the stock unwound", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a"), u0 = W.bal(ADDR.usdc, ADDR.user) + 50n * USD;
  await S.solverPass(io, ENV);
  W.advance(116_000); // 4 s left: under the 6 s stop
  const j = await W.run(io, r.id, DONE, { max: 600 });
  assert.deepEqual([j.state, W.counts.fill_buy, W.bal(ADDR.usdc, ADDR.user)], ["UNWOUND", 0, u0]);
});
test("three counted fill reverts in a row set the kill switch (the order with a purchase is still filled); a landed fill resets the count", async () => {
  const W = await makeWorld(), io = W.io("a");
  const r0 = await W.quoteAndOpen("buy", 50n * USD);
  W.fail.push({ action: "fill_buy", mode: "revert" }, { action: "fill_buy", mode: "revert" });
  await W.run(io, r0.id, DONE);
  assert.equal((await W.store.get("snf:kill")).v, null, "two reverts, then a fill that landed: no kill, and the count starts again");
  W.advance(31_000);
  const r = await W.quoteAndOpen("buy", 50n * USD, { user: ADDR.user2 });
  W.fail.push({ action: "fill_buy", mode: "revert" }, { action: "fill_buy", mode: "revert" }, { action: "fill_buy", mode: "revert" });
  const j = await W.run(io, r.id, DONE);
  const kill = (await W.store.get("snf:kill")).v;
  assert.ok(kill && /reverted/.test(kill.reason) && kill.by === "solver");
  assert.deepEqual([j.state, W.counts.fill_buy, W.counts.decline], ["FILLED", 2, 0], "the order that already had its purchase was completed under the switch");
  assert.equal(A.fillRevertCounts("SE: deadline passed"), false);
});
test("structured logs: named fields only, never a key, a signature or validator metadata", async () => {
  const W = await makeWorld(), b = await W.quoteAndOpen("buy", 50n * USD), s = await W.quoteAndOpen("sell", E18 / 10n, { user: ADDR.user2 }), io = W.io("a");
  await W.run(io, b.id, DONE); await W.run(io, s.id, DONE);
  const all = JSON.stringify(W.logs), rec = (await W.store.get(M.store.K.quote(b.quote.quoteId))).v;
  assert.ok(W.logs.length > 10 && W.logs.every((r) => typeof r.ev === "string"));
  for (const secret of ["test-only-quote-key", rec.hmac, "0x5151515151", "0x5252525252"]) assert.equal(all.includes(secret), false);
  assert.equal(JSON.stringify([await W.job(b.id), await W.job(s.id)]).includes("0x5151515151"), false, "the metadata is never stored in the journal row");
  const src = ["lib/server/starknet/stockFastSolver.ts", "lib/server/starknet/stockFastWorker.ts", "lib/server/starknet/stockFastLive.ts"].map((p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8")).join("\n");
  assert.equal(/log\([^)]*(signer|STOCK_FAST_[A-Z_]*KEY|privateKey|hmac\b)/.test(src), false, "no log call names a key");
  assert.deepEqual([...new Set([...src.matchAll(/process\.env\.(STOCK_FAST_[A-Z_]*KEY)/g)].map((m) => m[1]))].sort(), ["STOCK_FAST_BAND_KEY", "STOCK_FAST_GUARD_KEY", "STOCK_FAST_HMAC_KEY", "STOCK_FAST_QUOTE_KEY", "STOCK_FAST_RH_KEY", "STOCK_FAST_SN_KEY"], "keys are read from the environment by name, in the live module only");
  // the instant quote key (STOCK_FAST_QUOTE_KEY, a Stark key since instant mode; the HMAC key moved to STOCK_FAST_HMAC_KEY) is read only inside quoteSigner, which needs the quoter role
  const live = readFileSync(new URL("../lib/server/starknet/stockFastLive.ts", import.meta.url), "utf8");
  const at = live.indexOf("process.env.STOCK_FAST_QUOTE_KEY"), fn = live.lastIndexOf("export function quoteSigner", at);
  assert.ok(fn > 0 && at - fn < 400 && live.slice(fn, at).includes('hasRole("quoter")'), "the quote key is read only by quoteSigner, after the role check");
});
test("in-flight counts and pending sends, as the heartbeat reports them", () => {
  const j = (p) => ({ id: "0x1", side: "buy", ticker: "SPY", state: "SEEN", ...p });
  const f = S.inFlight([j({ state: "RH_SENT" }), j({ state: "LOCKED" }), j({ state: "FILLED" }), j({ side: "sell", state: "WAIT_FINAL" }), j({ side: "sell", state: "SOLD" }), j({ state: "UNWIND_BURN_SENT", settle: {} })]);
  assert.deepEqual(f, { buysInFlight: 2, buysByTicker: { SPY: 2 }, sellsUnreleased: 2, sellsByTicker: { SPY: 2 } });
  assert.deepEqual(S.pendingOut([j({ state: "RH_SENT", buy: { usdgIn: "49" } }), j({ side: "sell", state: "FILL_SENT", sell: { gross: "59" } }), j({ state: "LOCKED", buy: { usdgIn: "7" } })]), { sn6: 59n, rh6: 49n });
});

// ───────────────────────────── the process loop ─────────────────────────────

function worker(o = {}) {
  const d = {
    t: 0, passes: 0, beats: [], logs: [], held: o.held ?? null, kill: null, failPass: 0, leaseDown: false,
    now: () => d.t, sleep: async (ms) => { d.t += Math.max(ms, 1); if (d.stopAt && d.t >= d.stopAt) d.ac.abort(); },
    lease: { take: async () => { if (d.leaseDown) throw new Error("store down"); if (d.held && d.held !== "me") return false; d.held = "me"; return true; }, drop: async () => { if (d.held === "me") d.held = null; d.dropped = true; } },
    killed: async () => { if (d.killUnread) throw new Error("unread"); return d.kill; },
    pass: async () => { d.passes++; if (d.failPass > 0) { d.failPass--; throw new Error("rpc down"); } return { seen: 0, stepped: 0, active: 0 }; },
    stats: async () => ({ snUsdc6: "1", rhUsdg6: "1", strkRaw: "1", ethWei: "1", buysOff: false, sellsOff: false, buysInFlight: 0, buysByTicker: {}, sellsUnreleased: 0, sellsByTicker: {} }),
    beat: async (b) => { d.beats.push(b); }, log: (r) => d.logs.push(r), owner: "me", passMs: 300, statsEvery: 1, ac: new AbortController(),
  };
  return d;
}
test("a second instance exits at once while the first holds the lease", async () => {
  const d = worker({ held: "other" });
  assert.equal(await WK.runSolver(d, d.ac.signal), "not_leader");
  assert.equal(d.passes, 0);
  const e = worker(); e.leaseDown = true;
  assert.equal(await WK.runSolver(e, e.ac.signal), "not_leader", "a store that can't say is not a lease");
});
test("heartbeat every pass, graceful stop: lease released, last beat says stopped", async () => {
  const d = worker(); d.stopAt = 3_000;
  assert.equal(await WK.runSolver(d, d.ac.signal), "stopped");
  assert.ok(d.passes >= 9 && d.beats.length === d.passes + 1);
  assert.ok(d.beats.slice(0, -1).every((b) => b.leader && b.killed === null && b.by === "me"));
  assert.deepEqual([d.beats.at(-1).leader, d.beats.at(-1).killed, d.dropped, d.held], [false, "stopped", true, null]);
});
test("a lost lease stops the stepping until it is back", async () => {
  const d = worker(); d.stopAt = 30_000;
  const real = d.sleep; d.sleep = async (ms) => { await real(ms); if (d.t >= 6_000 && d.t < 18_000) d.held = "other"; else if (d.held === "other") d.held = null; };
  const marks = []; const p = d.pass; d.pass = async () => { marks.push(d.t); return p(); };
  await WK.runSolver(d, d.ac.signal);
  assert.equal(marks.some((t) => t > 9_500 && t < 18_000), false, "no pass while another process holds the lease");
  assert.ok(marks.some((t) => t > 19_000), "stepping resumes with the lease");
  assert.ok(d.beats.some((b) => b.leader === false && b.killed === null));
});
test("the kill switch is in every heartbeat, and an unreadable switch counts as set", async () => {
  const d = worker(); d.stopAt = 2_000; d.kill = "by hand";
  await WK.runSolver(d, d.ac.signal);
  assert.ok(d.beats.slice(0, -1).every((b) => b.killed === "by hand"));
  assert.ok(d.passes > 0, "passes keep running under the switch: orders with a purchase still finish");
  const e = worker(); e.stopAt = 1_000; e.killUnread = true;
  await WK.runSolver(e, e.ac.signal);
  assert.ok(e.beats[0].killed && /couldn't be read/.test(e.beats[0].killed));
});
test("backoff after failed passes: doubling, capped, reset by a pass that works", async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 20].map(WK.backoffMs), [0, 500, 1_000, 2_000, 4_000, 30_000]);
  const d = worker(); d.stopAt = 20_000; d.failPass = 4;
  const marks = []; const p = d.pass; d.pass = async () => { marks.push(d.t); return p(); };
  await WK.runSolver(d, d.ac.signal);
  const gaps = marks.slice(1, 5).map((t, i) => t - marks[i]);
  assert.ok(gaps[0] >= 500 && gaps[1] >= 1_000 && gaps[2] >= 2_000 && gaps[3] >= 4_000, JSON.stringify(gaps));
  assert.ok(marks.at(-1) - marks.at(-2) <= 600, "back to the normal pace");
  assert.equal(d.logs.filter((l) => l.ev === "pass_failed").length, 4);
});
test("float cycle: balances into the heartbeat, a shortfall above $25 sets the kill switch, a surplus does nothing", async () => {
  const W = await makeWorld(), io = W.io("a");
  const first = await WK.floatCycle(io, ENV, null);
  assert.deepEqual([first.snUsdc6, first.rhUsdg6, first.buysOff, first.sellsOff], [String(1_500n * USD), String(1_500n * USD), false, false]);
  W.credit(ADDR.usdc, ADDR.solverSn, 900n * USD); W.advance(1_000);
  await WK.floatCycle(io, ENV, null);
  assert.equal((await W.store.get("snf:kill")).v, null, "a stranger's deposit is logged as an unsolicited credit, nothing else");
  assert.ok(W.logs.some((l) => l.ev === "unsolicited_credit"));
  W.rh.usdg -= 2n * USD; W.advance(1_000);
  await WK.floatCycle(io, ENV, null);
  assert.equal((await W.store.get("snf:kill")).v, null);
  assert.ok(W.alarms.some((a) => a.key.startsWith("fast:ledger")), "over $1 short: an alarm");
  W.rh.usdg -= 30n * USD; W.advance(1_000);
  await WK.floatCycle(io, ENV, null);
  assert.match((await W.store.get("snf:kill")).v.reason, /short of the ledger/);
  W.strk = 10n * E18;
  const low = await WK.floatCycle(io, ENV, "killed");
  assert.deepEqual([low.buysOff, low.sellsOff], [true, true], "under the gas floors both sides are off");
  assert.ok(W.logs.filter((l) => l.ev === "float_action").every((l) => l.outcome === "planned"), "nothing is executed without the flag");
});
test("a normal buy and sell leave the ledger and the balances in agreement", async () => {
  const W = await makeWorld(), io = W.io("a");
  await WK.floatCycle(io, ENV, null);
  const b = await W.quoteAndOpen("buy", 50n * USD), s = await W.quoteAndOpen("sell", E18 / 10n, { user: ADDR.user2 });
  await W.run(io, b.id, DONE); await W.run(io, s.id, DONE);
  await WK.floatCycle(io, ENV, null);
  assert.equal((await W.store.get("snf:kill")).v, null);
  assert.equal(W.alarms.filter((a) => a.key.startsWith("fast:ledger")).length, 0);
});
