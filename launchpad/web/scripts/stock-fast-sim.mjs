// STARKPad stocks fast lane: THE DRY-RUN SIMULATOR. Plays the solver (the real state machine and the real quote
// logic) against in-memory chains (scripts/stock-fast-mock.mjs) through: buy, sell, decline, timeout-refund, a crash
// and restart at every send (before it, and after it with the answer lost), validator-stale, float-empty, two-instance
// races (with working leases and with broken ones), the kill switch, a nonce error, a held release, the loss limit.
// Prints a pass/fail table and exits 1 on any failure. No network, no key, no store outside this process.
//
//   cd launchpad/web && node --experimental-strip-types scripts/stock-fast-sim.mjs
//
// It is also part of the tests: scripts/stock-fast-sim.test.mjs runs runSim() and fails on any failed row.
import { makeWorld, M, ENV, ADDR, DONE, USD, E18, FAST } from "./stock-fast-mock.mjs";

const A = M.abi;
const st = (W, id) => W.sn.orders.get("0x" + BigInt(id).toString(16))?.state;
const usdc = (W, who = ADDR.user) => W.bal(ADDR.usdc, who), stk = (W, who = ADDR.user) => W.bal(ADDR.sToken, who);
/** What must hold for EVERY order at the end of EVERY scenario: at most one purchase, at most one fill, and the
 *  user either has the trade (at least the signed minimum) or the full amount back, never both, never neither. */
function invariants(W, orders, start) {
  const out = [];
  out.push(["at most one purchase per order", W.counts.buyAndLock <= orders.filter((o) => o.side === "buy").length && [...W.rh.bought.keys()].length === W.counts.buyAndLock]);
  out.push(["at most one fill per order", W.counts.fill_buy + W.counts.fill_sell <= orders.length]);
  let ok = true;
  for (const o of orders) {
    const s = st(W, o.id), rec = W.sn.orders.get("0x" + BigInt(o.id).toString(16));
    if (s === A.ORDER_OPEN && W.nowS() <= Number(o.order.deadline)) continue; // still inside its time: nothing owed yet
    if (s === A.ORDER_FILLED) ok &&= o.side === "buy" ? rec.delivered >= o.order.minOut : rec.paid >= o.order.minOut;
    else ok &&= s === A.ORDER_REFUNDED || s === A.ORDER_DECLINED;
  }
  out.push(["every order is filled at or above its minimum, or refunded in full", ok]);
  if (start) {
    const spent = orders.filter((o) => st(W, o.id) === A.ORDER_FILLED && o.side === "buy").reduce((a, o) => a + o.order.amountIn, 0n);
    const paid = orders.filter((o) => st(W, o.id) === A.ORDER_FILLED && o.side === "sell").reduce((a, o) => a + W.sn.orders.get("0x" + BigInt(o.id).toString(16)).paid, 0n);
    const open = orders.filter((o) => st(W, o.id) === A.ORDER_OPEN && o.side === "buy").reduce((a, o) => a + o.order.amountIn, 0n);
    out.push(["the user's USDC is exactly start - filled buys + sale proceeds", usdc(W) === start.usdc - spent + paid - open]);
  }
  return out;
}
const leaked = (W) => !W.logs.some((r) => /test-only-quote-key|0x5151515151|0x5252525252|private|secret/i.test(JSON.stringify(r)));

const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });

scenario("buy, small (acts on pre-confirmed)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) }, s0 = stk(W);
  const r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  const early = await W.job(r.id);
  const j = await W.run(io, r.id, DONE);
  return [
    ["purchase sent in the first pass, before L2 acceptance", early.state === "RH_SENT" && W.counts.buyAndLock === 1],
    ["filled once", j.state === "FILLED" && W.counts.fill_buy === 1 && W.counts.buyAndLock === 1],
    ["user holds the stock, at least the minimum", stk(W) - s0 >= r.order.minOut],
    ["the delivered amount carries the order's tag", A.tagOk(r.id, stk(W) - s0)],
    ["trade row only with the accepted receipt", M.solver.jobView(early).showRow === false && M.solver.jobView(j).showRow === true],
    ["logs carry no key and no signature", leaked(W)],
    ...invariants(W, [{ ...r, side: "buy" }], start),
  ];
});
scenario("buy above $100 (waits for accepted on L2)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const r = await W.quoteAndOpen("buy", 300n * USD), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  const early = await W.job(r.id), sentEarly = W.counts.buyAndLock;
  const j = await W.run(io, r.id, DONE);
  return [["nothing sent while the open is only pre-confirmed", early.state === "SEEN" && sentEarly === 0], ["filled once after acceptance", j.state === "FILLED" && W.counts.buyAndLock === 1 && W.counts.fill_buy === 1], ...invariants(W, [{ ...r, side: "buy" }], start)];
});
scenario("buy seen by one provider only (waits, then needs acceptance)", async () => {
  const W = await makeWorld(); W.sn.seenBy = 1;
  const r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  const sentEarly = W.counts.buyAndLock;
  const j = await W.run(io, r.id, DONE);
  return [["nothing sent on one provider's word", sentEarly === 0], ["filled after acceptance", j.state === "FILLED" && W.counts.buyAndLock === 1]];
});
scenario("sell (paid first, stock released after acceptance)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) }, s0 = stk(W);
  const r = await W.quoteAndOpen("sell", E18 / 10n), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  await M.solver.solverPass(io, ENV);
  const paidEarly = usdc(W) - start.usdc, settledEarly = W.counts.settle, early = await W.job(r.id);
  const j = await W.run(io, r.id, DONE);
  return [
    ["user paid at least the minimum, at most the quote", paidEarly >= r.order.minOut && paidEarly <= BigInt(r.quote.expected)],
    ["no release before the fill is accepted on L2", settledEarly === 0 && early.state === "WAIT_FINAL"],
    ["no trade row before the accepted receipt", M.solver.jobView(early).showRow === false],
    ["sold once on Robinhood Chain", j.state === "SOLD" && W.counts.settle === 1 && W.counts.fill_sell === 1],
    ["user's tokens left the wallet once", s0 - stk(W) === E18 / 10n],
    ...invariants(W, [{ ...r, side: "sell" }], start),
  ];
});
scenario("sell above $100 (release waits 6 blocks)", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("sell", E18 / 2n), io = W.io("a");
  let at = null, block0 = null;
  for (let i = 0; i < 200 && W.counts.settle === 0; i++) { await M.solver.solverPass(io, ENV); const j = await W.job(r.id); if (j.state === "WAIT_FINAL" && block0 === null) block0 = j.settle?.burnBlock ?? W.sn.block; W.advance(300); }
  at = W.sn.block;
  const j = await W.run(io, r.id, DONE);
  return [["released no earlier than 6 blocks after the fill", block0 !== null && at >= block0 + FAST.finalBlocks], ["sold once", j.state === "SOLD" && W.counts.settle === 1]];
});
scenario("decline (price moved after the quote)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const r = await W.quoteAndOpen("buy", 50n * USD);
  W.priceE6 = (W.priceE6 * 102n) / 100n; W.refPriceE6 = W.priceE6;
  const io = W.io("a"), j = await W.run(io, r.id, DONE);
  return [["declined on chain", j.state === "DECLINED" && st(W, r.id) === A.ORDER_DECLINED && W.counts.decline === 1], ["nothing bought", W.counts.buyAndLock === 0], ["user has every dollar back", usdc(W) === start.usdc], ["page shows a refund, not a trade", M.solver.jobView(j).refund === "done" && !M.solver.jobView(j).showRow], ...invariants(W, [{ ...r, side: "buy" }], start)];
});
scenario("an order with no quote is ignored (never declined, never filled)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const order = { side: A.SIDE_BUY, user: ADDR.user, solver: ADDR.solverSn, token: ADDR.sToken, amountIn: 50n * USD, minOut: 1n, maxFeeBps: 50, deadline: BigInt(W.nowS() + 100), nonce: "0x77", quoteId: "0xbad" };
  const r = W.userOpen(order), io = W.io("a");
  const j = await W.run(io, r.id, DONE, { max: 20 });
  W.advance(120_000); W.refund(r.id);
  return [["ignored", j.state === "IGNORED"], ["no transaction of any kind was sent for it", W.counts.sendsTried === 0], ["the user's own refund works after the deadline", usdc(W) === start.usdc]];
});
scenario("a quote used once cannot serve a second order", async () => {
  const W = await makeWorld();
  const r = await W.quoteAndOpen("buy", 50n * USD);
  const second = W.userOpen({ ...r.order, nonce: "0x999" }), io = W.io("a");
  await W.run(io, r.id, DONE); const j2 = await W.run(io, second.id, DONE, { max: 30 });
  return [["one purchase for one quote", W.counts.buyAndLock === 1], ["the second order is ignored", j2.state === "IGNORED"]];
});
scenario("timeout refund (solver away until after the deadline)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const r = await W.quoteAndOpen("buy", 50n * USD);
  W.advance(125_000);
  const io = W.io("a"), j = await W.run(io, r.id, DONE);
  return [["refunded by the solver's own refund call", j.state === "REFUNDED" && W.counts.refund === 1], ["nothing bought", W.counts.buyAndLock === 0], ["user has every dollar back", usdc(W) === start.usdc], ...invariants(W, [{ ...r, side: "buy" }], start)];
});
scenario("validator-stale at the quote (no fast quote, standard route offered)", async () => {
  const W = await makeWorld(); W.lanes.rhsn = false; await W.publish();
  const a = await M.quote.fastQuote(W.quoteDeps(), { side: "buy", ticker: "SPY", user: ADDR.user, amount: String(50n * USD) });
  return [["no fast quote", a.lane !== "fast" && a.reason === "validators"], ["the standard route is offered", a.lane === "standard"]];
});
scenario("validator-stale after the purchase (refund the user, unwind the stock)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  W.validators.rh = false;
  const mid = await W.run(io, r.id, (j) => j.userOutcome === "refunded", { max: 600 });
  const refundedAt = (W.t - mid.seenAt) / 1000;
  W.validators.rh = true;
  const j = await W.run(io, r.id, DONE, { max: 600 });
  return [
    ["one purchase, no fill", W.counts.buyAndLock === 1 && W.counts.fill_buy === 0],
    ["user refunded in full, within the promised time", usdc(W) === start.usdc && refundedAt <= M.fast.refundWithinS("buy")],
    ["the stock was delivered to the solver, burned back and sold", j.state === "UNWOUND" && W.counts.process === 1 && W.counts.burn === 1 && W.counts.settle === 1],
    ["no stock left on the solver's Starknet account", W.bal(ADDR.sToken, ADDR.solverSn) === 0n],
    ...invariants(W, [{ ...r, side: "buy" }], start),
  ];
});
scenario("float-empty at the quote (no fast quote, standard route offered)", async () => {
  const W = await makeWorld(); W.rh.usdg = 10n * USD; await W.publish();
  const a = await M.quote.fastQuote(W.quoteDeps(), { side: "buy", ticker: "SPY", user: ADDR.user, amount: String(50n * USD) });
  const W2 = await makeWorld({ solverUsdc: 5n * USD }); await W2.publish();
  const b = await M.quote.fastQuote(W2.quoteDeps(), { side: "sell", ticker: "SPY", user: ADDR.user, amount: String(E18 / 10n) });
  return [["buy: no fast quote, reason float, standard offered", a.lane === "standard" && a.reason === "float"], ["sell: no fast quote, reason float, standard offered", b.lane === "standard" && b.reason === "float"]];
});
scenario("float drained between the quote and the order (declined, refunded)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const r = await W.quoteAndOpen("buy", 50n * USD);
  W.rh.usdg = 10n * USD;
  const io = W.io("a"), j = await W.run(io, r.id, DONE);
  return [["declined, nothing bought", j.state === "DECLINED" && W.counts.buyAndLock === 0], ["user has every dollar back", usdc(W) === start.usdc]];
});
// crash and restart at every send, before it and after it (the answer lost), then a new process takes over
for (const [side, action] of [["buy", "buyAndLock"], ["buy", "fill_buy"], ["sell", "fill_sell"], ["sell", "settle"]]) for (const mode of ["before", "after"]) {
  scenario(`crash ${mode} ${action}, a new process takes over`, async () => {
    const W = await makeWorld(), start = { usdc: usdc(W) }, s0 = stk(W);
    const r = await W.quoteAndOpen(side, side === "buy" ? 50n * USD : E18 / 10n), a = W.io("a");
    W.fail.push({ action, mode, die: a });
    for (let i = 0; i < 60 && !a.dead; i++) { await M.solver.solverPass(a, ENV).catch(() => {}); W.advance(300); }
    W.advance(31_000); // the dead process's order lease runs out
    const b = W.io("b"), j = await W.run(b, r.id, DONE, { max: 600 });
    const done = side === "buy" ? j.state === "FILLED" && W.counts.buyAndLock === 1 && W.counts.fill_buy === 1 && stk(W) - s0 >= r.order.minOut : j.state === "SOLD" && W.counts.fill_sell === 1 && W.counts.settle === 1 && usdc(W) - start.usdc >= r.order.minOut;
    return [["the first process died at the send", a.dead], ["finished exactly once by the second process", done], ...invariants(W, [{ ...r, side }], start)];
  });
}
for (const action of ["decline", "refund"]) for (const mode of ["before", "after"]) {
  scenario(`crash ${mode} ${action}, a new process takes over`, async () => {
    const W = await makeWorld(), start = { usdc: usdc(W) };
    const r = await W.quoteAndOpen("buy", 50n * USD), a = W.io("a");
    if (action === "decline") { W.priceE6 = (W.priceE6 * 102n) / 100n; W.refPriceE6 = W.priceE6; } else W.advance(125_000);
    W.fail.push({ action, mode, die: a });
    for (let i = 0; i < 60 && !a.dead; i++) { await M.solver.solverPass(a, ENV).catch(() => {}); W.advance(300); }
    W.advance(31_000);
    const b = W.io("b"), j = await W.run(b, r.id, DONE, { max: 800 });
    return [["the first process died at the send", a.dead], ["the user is refunded exactly once", usdc(W) === start.usdc && W.counts.decline + W.counts.refund === 1 && (j.state === "DECLINED" || j.state === "REFUNDED")], ["nothing bought", W.counts.buyAndLock === 0]];
  });
}
scenario("a fresh process for every single pass (restart at each state)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const b = await W.quoteAndOpen("buy", 50n * USD), s = await W.quoteAndOpen("sell", E18 / 10n, { user: ADDR.user });
  let n = 0;
  for (let i = 0; i < 300; i++) { await M.solver.solverPass(W.io(`p${n++}`), ENV); const [x, y] = [await W.job(b.id), await W.job(s.id)]; if (x && y && DONE(x) && DONE(y)) break; W.advance(300); }
  return [["buy filled once", W.counts.buyAndLock === 1 && W.counts.fill_buy === 1], ["sell paid and sold once", W.counts.fill_sell === 1 && W.counts.settle === 1], ...invariants(W, [{ ...b, side: "buy" }, { ...s, side: "sell" }], start)];
});
scenario("answer lost after the purchase (no death): no second purchase", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  W.fail.push({ action: "buyAndLock", mode: "after" });
  const j = await W.run(io, r.id, DONE);
  return [["one purchase, one fill", j.state === "FILLED" && W.counts.buyAndLock === 1 && W.counts.fill_buy === 1]];
});
scenario("nonce error on the fill: state recomputed from chain, filled once", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  W.fail.push({ action: "fill_buy", mode: "nonce" });
  const j = await W.run(io, r.id, DONE);
  return [["filled once", j.state === "FILLED" && W.counts.fill_buy === 1 && W.counts.buyAndLock === 1]];
});
scenario("purchase reverted (nothing spent): declined, refunded", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) }, g0 = (await makeWorld()).rh.usdg;
  const r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  W.fail.push({ action: "buyAndLock", mode: "revert" });
  const j = await W.run(io, r.id, DONE);
  return [["declined", j.state === "DECLINED"], ["no USDG spent", W.rh.usdg === g0], ["user has every dollar back", usdc(W) === start.usdc]];
});
scenario("two instances, working leases (3 orders)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const o1 = await W.quoteAndOpen("buy", 50n * USD), o2 = await W.quoteAndOpen("buy", 60n * USD, { user: ADDR.user2 }), o3 = await W.quoteAndOpen("sell", E18 / 10n, { user: ADDR.user2 });
  const a = W.io("a"), b = W.io("b");
  for (let i = 0; i < 200; i++) { await Promise.all([M.solver.solverPass(a, ENV), M.solver.solverPass(b, ENV)]); const js = await Promise.all([o1, o2, o3].map((o) => W.job(o.id))); if (js.every((j) => j && DONE(j))) break; W.advance(300); }
  return [["two purchases for two buys", W.counts.buyAndLock === 2], ["two buy fills, one sell fill, one sale", W.counts.fill_buy === 2 && W.counts.fill_sell === 1 && W.counts.settle === 1], ["no send reverted (the leases kept them apart)", W.counts.reverted === 0]];
});
scenario("two instances, BROKEN leases (the chain alone prevents a double fill)", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) }, s0 = stk(W);
  const o1 = await W.quoteAndOpen("buy", 50n * USD), o3 = await W.quoteAndOpen("sell", E18 / 10n);
  const a = W.io("a"), b = W.io("b");
  for (const io of [a, b]) { io.lease = async () => true; io.unlease = async () => {}; }
  for (let i = 0; i < 200; i++) { await Promise.all([M.solver.solverPass(a, ENV), M.solver.solverPass(b, ENV)]); const js = await Promise.all([o1, o3].map((o) => W.job(o.id))); if (js.every((j) => j && DONE(j))) break; W.advance(300); }
  return [["one purchase", W.counts.buyAndLock === 1], ["one buy fill, one sell fill, one sale", W.counts.fill_buy === 1 && W.counts.fill_sell === 1 && W.counts.settle === 1], ["the user was paid once and got the stock once", usdc(W) - start.usdc + 50n * USD >= o3.order.minOut && usdc(W) - start.usdc + 50n * USD <= BigInt(o3.quote.expected) && stk(W) - s0 + E18 / 10n >= o1.order.minOut], ...invariants(W, [{ ...o1, side: "buy" }, { ...o3, side: "sell" }])];
});
scenario("kill switch before anything was sent: declined", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) };
  const r = await W.quoteAndOpen("buy", 50n * USD);
  await M.store.setKill(W.store, "test", "owner", W.t);
  const j = await W.run(W.io("a"), r.id, DONE);
  return [["declined, nothing bought", j.state === "DECLINED" && W.counts.buyAndLock === 0], ["user has every dollar back", usdc(W) === start.usdc]];
});
scenario("kill switch after the purchase: the order is still filled, never declined", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("buy", 50n * USD), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  await M.store.setKill(W.store, "test", "owner", W.t);
  const j = await W.run(io, r.id, DONE);
  const r2 = W.userOpen({ ...r.order, nonce: "0x4242" });
  return [["filled", j.state === "FILLED" && W.counts.fill_buy === 1], ["never declined", W.counts.decline === 0], ["the kill switch stays set (only the owner clears it)", !!(await W.store.get("snf:kill")).v], ["a later order is not accepted", (await W.run(io, r2.id, DONE, { max: 30 })).state === "IGNORED"]];
});
scenario("release held for room, then sold", async () => {
  const W = await makeWorld(), r = await W.quoteAndOpen("sell", E18 / 10n), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  W.rh.room = { available: 0n, availableSale: 0n, paused: false };
  const held = await W.run(io, r.id, (j) => j.state === "HELD" && W.alarms.some((a) => a.key.startsWith("fast:held")), { max: 600 });
  const paid = W.counts.fill_sell;
  W.rh.room = { available: 50n * E18, availableSale: 50n * E18, paused: false };
  const j = await W.run(io, r.id, DONE);
  return [["the user was paid before the release", paid === 1], ["held with an alarm after 120 s", held.state === "HELD"], ["sold once room is back", j.state === "SOLD" && W.counts.settle === 1]];
});
scenario("second sale of a ticker while one is unreleased: declined", async () => {
  const W = await makeWorld(), r1 = await W.quoteAndOpen("sell", E18 / 10n), io = W.io("a");
  await M.solver.solverPass(io, ENV);
  const r2 = await W.quoteAndOpen("sell", E18 / 10n, { user: ADDR.user2 });
  await M.solver.solverPass(io, ENV);
  const j2 = await W.run(io, r2.id, DONE, { max: 60 });
  return [["the second sale is declined, its tokens returned", j2.state === "DECLINED" && W.bal(ADDR.sToken, ADDR.user2) === 20n * E18], ["only one fill", W.counts.fill_sell === 1]];
});
scenario("stranded stock that fell under its sale floor is held, not dumped", async () => {
  const W = await makeWorld(), start = { usdc: usdc(W) }, r = await W.quoteAndOpen("buy", 400n * USD), io = W.io("a");
  W.validators.rh = false;
  await W.run(io, r.id, (j) => j.userOutcome === "refunded", { max: 800 });
  W.validators.rh = true; W.priceE6 = (W.priceE6 * 90n) / 100n; W.refPriceE6 = W.priceE6; // the stock fell 10% while stranded
  const j = await W.run(io, r.id, (x) => x.state === "HELD" && W.alarms.some((a) => a.key.startsWith("fast:held")), { max: 800 });
  return [["the user was refunded in full", usdc(W) === start.usdc], ["the stock waits in its sell box with an alarm (no sale under the floor)", j.state === "HELD" && W.counts.settle === 0]];
});
scenario("realised losses above the hourly limit set the kill switch", async () => {
  const W = await makeWorld({ solverUsdc: 5_000n * USD }), io = W.io("a");
  W.sellSpreadBps = 140; // every sale on Robinhood Chain comes back 1.4% under the route's quote
  let sold = 0;
  for (let i = 0; i < 4; i++) { const r = await W.quoteAndOpen("sell", (E18 * 3n) / 4n); if (!r.id) break; const j = await W.run(io, r.id, DONE); if (j.state === "SOLD") sold++; W.advance(11_000); }
  const kill = (await W.store.get("snf:kill")).v;
  await W.publish();
  const after = await M.quote.fastQuote(W.quoteDeps("ip-after"), { side: "buy", ticker: "SPY", user: ADDR.user2, amount: String(50n * USD) });
  return [["every user was paid", W.counts.fill_sell === sold && sold >= 3], ["the kill switch is set, by the solver, for the loss", !!kill && kill.by === "solver" && /loss/.test(kill.reason)], ["no fast quote after it", after.lane !== "fast" && after.reason === "killed"]];
});

export async function runSim() {
  const rows = [];
  for (const s of scenarios) {
    try { for (const [check, ok] of await s.fn()) rows.push({ scenario: s.name, check, ok: !!ok }); }
    catch (e) { rows.push({ scenario: s.name, check: `threw: ${String(e?.stack ?? e).split("\n").slice(0, 3).join(" | ")}`, ok: false }); }
  }
  // instant mode (scripts/stock-fast-sim-instant.mjs): every scenario ends with no user funds held and the ledger balanced
  const { instantScenarios } = await import("./stock-fast-sim-instant.mjs");
  for (const s of instantScenarios) {
    try { for (const [check, ok] of await s.fn()) rows.push({ scenario: s.name, check, ok: !!ok }); }
    catch (e) { rows.push({ scenario: s.name, check: `threw: ${String(e?.stack ?? e).split("\n").slice(0, 3).join(" | ")}`, ok: false }); }
  }
  return rows;
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const rows = await runSim();
  let last = "";
  for (const r of rows) { if (r.scenario !== last) { console.log(`\n${r.scenario}`); last = r.scenario; } console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.check}`); }
  const bad = rows.filter((r) => !r.ok).length;
  console.log(`\n${rows.length - bad} passed, ${bad} failed, ${new Set(rows.map((r) => r.scenario)).size} scenarios`);
  process.exit(bad ? 1 : 0);
}
