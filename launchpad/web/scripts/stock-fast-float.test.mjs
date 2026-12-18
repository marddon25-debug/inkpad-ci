// STARKPad stocks fast lane: float, gas and rebalance PLANNING (design S v2 5.5, 5.8). Planning and logging only:
// a transfer is executed only with STOCK_FAST_EXECUTE_TRANSFERS=1 AND an executor.
import assert from "node:assert/strict";
import test from "node:test";
import { M, USD, E18 } from "./stock-fast-mock.mjs";
delete process.env.STOCK_FAST_EXECUTE_TRANSFERS;
const FL = M.float, T = 1_500n * USD;
const st = (p) => ({ sn6: T, rh6: T, moving: null, outsideSince: null, ordersInTransit: 0, lastSweepAt: 0, killed: false, now: 10 * 3_600_000, ...p });

test("rebalance below 0.7 of target: half the difference, from the long side, at least $200, one at a time", () => {
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_050n * USD })).actions, [], "exactly 0.7 T: nothing");
  const a = FL.floatPlan(st({ sn6: 1_000n * USD, rh6: 2_000n * USD })).actions;
  assert.deepEqual(a.map((x) => [x.type, x.from, x.to, x.amount6]), [["rebalance", "robinhood", "starknet", 500n * USD]]);
  assert.deepEqual(FL.floatPlan(st({ sn6: 2_000n * USD, rh6: 1_000n * USD })).actions[0].from, "starknet");
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_000n * USD, rh6: 1_300n * USD })).actions, [], "a $150 move is under the $200 minimum");
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_000n * USD, rh6: 2_000n * USD, moving: { amount6: 500n * USD, since: 10 * 3_600_000 - 1_000, to: "starknet" } })).actions, [], "one rebalance in flight");
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_000n * USD, rh6: 2_000n * USD, killed: true })).actions, [], "none under the kill switch");
});
test("alarm outside 0.3 to 1.7 of target for 10 minutes, or a rebalance in flight for 5", () => {
  const now = 10 * 3_600_000;
  const first = FL.floatPlan(st({ sn6: 400n * USD, rh6: 2_600n * USD }));
  assert.equal(first.outsideSince, now);
  assert.equal(first.actions.some((a) => a.type === "alarm"), false, "not yet");
  const later = FL.floatPlan(st({ sn6: 400n * USD, rh6: 2_600n * USD, outsideSince: now - 601_000 }));
  assert.ok(later.actions.some((a) => a.type === "alarm" && a.key === "float:band"));
  assert.equal(FL.floatPlan(st({ outsideSince: now - 999_000 })).outsideSince, null, "back inside clears it");
  const stuck = FL.floatPlan(st({ sn6: 1_000n * USD, rh6: 2_000n * USD, moving: { amount6: 500n * USD, since: now - 301_000, to: "starknet" } }));
  assert.ok(stuck.actions.some((a) => a.key === "float:stuck"));
});
test("sweep only a surplus above 2.1 targets, only what is above target on both sides, hourly, with nothing in transit", () => {
  const a = FL.floatPlan(st({ sn6: 1_500n * USD, rh6: 1_800n * USD })).actions;
  assert.deepEqual(a.map((x) => [x.type, x.from, x.amount6]), [["sweep", "robinhood", 300n * USD]]);
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_500n * USD, rh6: 1_640n * USD })).actions, [], "2.09 T: no sweep");
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_400n * USD, rh6: 2_000n * USD })).actions, [], "a side under target: no sweep");
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_500n * USD, rh6: 1_800n * USD, ordersInTransit: 1 })).actions, []);
  assert.deepEqual(FL.floatPlan(st({ sn6: 1_500n * USD, rh6: 1_800n * USD, lastSweepAt: 10 * 3_600_000 - 60_000 })).actions, []);
});
test("ledger: only a shortfall acts ($1 alarm, $25 kill); sends in flight are not a shortfall; a surplus moves the expectation", () => {
  const r = (expected, actual, pending = 0n) => FL.reconcile({ expected6: expected * USD, actual6: actual * USD, pendingOut6: pending * USD });
  assert.deepEqual([r(1_500n, 1_500n).action, r(1_500n, 1_499n).action, r(1_500n, 1_498n).action, r(1_500n, 1_475n).action, r(1_500n, 1_474n).action], ["none", "none", "alarm", "alarm", "kill"]);
  assert.equal(r(1_500n, 1_450n, 50n).action, "none", "a purchase still in flight explains it");
  const up = r(1_500n, 9_999n);
  assert.deepEqual([up.action, up.surplus6, up.expected6], ["none", 8_499n * USD, 9_999n * USD]);
});
test("loss limit: realised losses in the last hour above $20; gains don't offset", () => {
  const e = (ago, result) => ({ at: 5 * 3_600_000 - ago, id: "0x1", kind: "unwind", usdc6: "0", usdg6: "0", result6: String(result) });
  const now = 5 * 3_600_000;
  assert.equal(FL.lossInHour([e(1_000, -7n * USD), e(2_000, -8n * USD), e(3_000, 30n * USD), e(3_700_000, -50n * USD)], now), 15n * USD);
  assert.equal(FL.lossTripped([e(1, -20n * USD)], now), false);
  assert.equal(FL.lossTripped([e(1, -20n * USD - 1n)], now), true);
});
test("an unexplained drop of the total float is the drop the ledger doesn't account for", () => {
  const now = 3_600_000 * 4, s = (ago, total) => ({ at: now - ago, total6: String(total * USD) });
  assert.equal(FL.unexplainedDrop([s(1_800_000, 3_000n), s(0, 2_940n)], [], now), 60n * USD);
  assert.equal(FL.unexplainedDrop([s(1_800_000, 3_000n), s(0, 2_940n)], [{ at: now - 1_000, id: "0x1", kind: "buy_lock", usdc6: "0", usdg6: String(-55n * USD), result6: "0" }], now), 5n * USD);
  assert.equal(FL.unexplainedDrop([s(1_800_000, 3_000n), s(0, 3_900n)], [], now), 0n, "a rise is nothing");
  assert.equal(FL.DROP_KILL_6, 50n * USD);
});
test("gas: levels, runway, refills capped per refill and per day; an unread balance is off", () => {
  const g = (p) => FL.gasPlan({ strk: 600n * E18, eth: 3n * 10n ** 16n, strkBurnHour: 0n, ethBurnHour: 0n, strkRefillsToday: 0, ethRefillsToday: 0, killed: false, ...p });
  assert.deepEqual([g({}).buysOff, g({}).sellsOff, g({}).actions], [false, false, []]);
  const low = g({ strk: 250n * E18 });
  assert.deepEqual(low.actions.filter((a) => a.type === "refill").map((a) => [a.token, a.amount]), [["STRK", 350n * E18]], "600 - 250 = 350, exactly the per-refill cap");
  assert.equal(g({ strk: 100n * E18 }).actions.find((a) => a.type === "refill").amount, 350n * E18, "capped");
  assert.equal(g({ strk: 100n * E18, strkRefillsToday: 4 }).actions.some((a) => a.type === "refill"), false, "4 a day");
  assert.equal(g({ strk: 100n * E18, killed: true }).actions.some((a) => a.type === "refill"), false);
  assert.deepEqual([g({ strk: 74n * E18 }).buysOff, g({ strk: 74n * E18 }).sellsOff, g({ strk: 19n * E18 }).sellsOff], [true, false, true]);
  assert.deepEqual([g({ eth: 29n * 10n ** 14n }).buysOff, g({ eth: 9n * 10n ** 14n }).sellsOff], [true, true]);
  assert.deepEqual([g({ strk: null }).buysOff, g({ eth: null }).sellsOff], [true, true]);
  assert.ok(g({ strkBurnHour: 160n * E18 }).actions.some((a) => a.type === "page" && a.key === "gas:STRK"), "600 STRK at 160 an hour is under 4 hours");
  assert.equal(g({ strkBurnHour: 0n }).runwayH.strk, Math.floor((600 / (171 / 4)) * 100) / 100, "an idle hour is counted at a quarter of the maximum rate");
});
test("a Relay quote is accepted only for a pinned Relay contract and the solver's own recipient; USDG parity gates buys", () => {
  const me = "0x0000000000000000000000000000000000501e50", data = "0xabcdef" + "0".repeat(24) + me.slice(2) + "00";
  assert.equal(FL.relayQuoteProblem({ to: FL.RELAY_TARGETS[0], data }, me), null);
  assert.match(FL.relayQuoteProblem({ to: "0x000000000000000000000000000000000000dead", data }, me), /pinned/);
  assert.match(FL.relayQuoteProblem({ to: FL.RELAY_TARGETS[1], data: "0xabcdef" }, me), /recipient/);
  assert.deepEqual([FL.parityBuysOff(40), FL.parityBuysOff(41), FL.parityBuysOff(null), FL.parityBuysOff(NaN)], [false, true, true, true]);
  const steps = FL.rebalanceSteps({ type: "rebalance", from: "starknet", to: "robinhood", amount6: 500n * USD, why: "" }, { sn: "0x1", arc: "0x0000000000000000000000000000000000000a4c", rh: me });
  assert.deepEqual(steps.map((s) => s.recipient), ["0x0000000000000000000000000000000000000a4c", me]);
});
test("transfers are planned and logged; executed only with the env flag AND an executor", async () => {
  const actions = [{ type: "rebalance", from: "robinhood", to: "starknet", amount6: 500n * USD, why: "w" }, { type: "refill", token: "STRK", amount: 5n, why: "w" }, { type: "page", key: "gas:STRK", text: "low" }];
  const run = async (o) => { const logs = [], alarms = [], calls = []; const out = await FL.runFloatPlan(actions, { log: (r) => logs.push(r), alarm: async (a) => { alarms.push(a); }, exec: o.exec ? { rebalance: async () => { calls.push("rebalance"); return "ref"; }, refill: async () => { throw new Error("no funds"); } } : undefined, enabled: o.enabled }); return { out, logs, alarms, calls }; };
  assert.equal(FL.transfersEnabled(), false, "default off");
  const off = await run({ exec: true });
  assert.deepEqual([off.out.map((x) => x.outcome), off.calls], [["planned", "planned", "alarmed"], []]);
  const noExec = await run({ enabled: true });
  assert.deepEqual(noExec.out.map((x) => x.outcome), ["planned", "planned", "alarmed"]);
  const on = await run({ exec: true, enabled: true });
  assert.deepEqual([on.out.map((x) => x.outcome), on.calls, on.alarms.length], [["executed", "failed", "alarmed"], ["rebalance"], 1]);
  process.env.STOCK_FAST_EXECUTE_TRANSFERS = "1"; assert.equal(FL.transfersEnabled(), true); delete process.env.STOCK_FAST_EXECUTE_TRANSFERS;
});
