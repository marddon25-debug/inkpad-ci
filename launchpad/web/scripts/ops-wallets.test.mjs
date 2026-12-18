// Ops wallets (lib/opsWallets/core.ts): burn measured from hourly balance + nonce snapshots, refills ignored, days
// and operations left, the REFILL decision with its exact top-up, and one alert per threshold crossing.
import assert from "node:assert/strict";
import { test } from "node:test";
const core = await import("../lib/opsWallets/core.ts");
const { HOUR, DAY } = core;
const E = 10n ** 18n;

test("snapshots: at most one per hour, nothing older than 8 days", () => {
  let h = [];
  const t0 = 1_000 * DAY;
  h = core.addSnapshot(h, [t0, "10", 1]);
  h = core.addSnapshot(h, [t0 + 10 * 60_000, "9", 2]); // 10 min later: skipped
  assert.equal(h.length, 1);
  h = core.addSnapshot(h, [t0 + HOUR, "9", 2]);
  assert.equal(h.length, 2);
  h = core.addSnapshot(h, [t0 + 9 * DAY, "1", 9]);
  assert.deepEqual(h.map((s) => s[1]), ["1"]); // the first two fell out of the window
});

test("burn counts drops only (a refill is not spend) and the nonce delta is the operation count", () => {
  const t = 2_000 * DAY;
  const hist = [[t - 3 * DAY, (5n * E).toString(), 100], [t - 2 * DAY, (4n * E).toString(), 110], [t - 1 * DAY - HOUR, (10n * E).toString(), 110] /* refilled +6 */, [t - 12 * HOUR, (9n * E).toString(), 130]];
  const b = core.burnOf(hist, [t, (8n * E).toString(), 150]);
  assert.equal(b.spent7d, 3n * E); // 1 + 1 + 1, the +6 refill ignored
  assert.equal(b.ops7d, 50);
  assert.equal(b.spent24h, 1n * E); // inside 24 h: 9 -> 8 only (the 10 reading is 25 h old)
  assert.equal(b.ops24h, 20);
});

test("assess: days and ops left, REFILL below the line or under 3 days, top-up to 14 days of burn", () => {
  const p = { floor: 1n * E, target: 2n * E };
  // 7 days covered, 7 USDC burned → 1/day; 2.5 left → 2.5 days → low (under 3 days) though above the floor
  const burn = { spent24h: 1n * E, spent7d: 7n * E, ops24h: 10, ops7d: 70, coveredMs: 7 * DAY };
  const a = core.assess(25n * E / 10n, burn, p);
  assert.equal(a.dailyBurn, 1n * E);
  assert.equal(a.daysLeft, 2.5);
  assert.equal(a.perOp, E / 10n);
  assert.equal(a.opsLeft, 25);
  assert.equal(a.low, true);
  assert.equal(a.refill, 14n * E - 25n * E / 10n); // up to 14 days of burn
  // plenty left: no refill
  const ok = core.assess(50n * E, burn, p);
  assert.equal(ok.low, false);
  assert.equal(ok.refill, null);
  // no history yet: only the floor decides, refill to the fixed target
  const none = { spent24h: null, spent7d: null, ops24h: null, ops7d: null, coveredMs: 0 };
  const fresh = core.assess(E / 2n, none, p);
  assert.equal(fresh.daysLeft, null);
  assert.equal(fresh.low, true);
  assert.equal(fresh.refill, 2n * E - E / 2n);
  assert.equal(core.assess(3n * E, none, p).low, false);
});

test("assess scales a short history to a daily rate", () => {
  // 6 hours covered, 0.25 spent → 1 per day
  const a = core.assess(10n * E, { spent24h: E / 4n, spent7d: E / 4n, ops24h: 5, ops7d: 5, coveredMs: 6 * HOUR }, { floor: 0n, target: 0n });
  assert.equal(a.dailyBurn, 1n * E);
  assert.equal(a.daysLeft, 10);
});

test("alerts fire once per crossing, re-arm after recovery, and an unread reading keeps its state", () => {
  let st = {};
  let r = core.crossings(new Set(["a:arc"]), st, 1);
  assert.deepEqual(r.notify, ["a:arc"]); st = r.next;
  r = core.crossings(new Set(["a:arc"]), st, 2);
  assert.deepEqual(r.notify, []); st = r.next; // still low: no repeat
  r = core.crossings(new Set(), st, 3, new Set(["a:arc"]));
  assert.deepEqual(r.notify, []); assert.ok(r.next["a:arc"]); st = r.next; // RPC blip: state kept
  r = core.crossings(new Set(), st, 4);
  assert.deepEqual(r.next, {}); st = r.next; // refilled: re-armed
  r = core.crossings(new Set(["a:arc"]), st, 5);
  assert.deepEqual(r.notify, ["a:arc"]);
});

test("roundUp gives a clean amount to send, never less than needed", () => {
  assert.equal(core.roundUp(123n, 100n), 200n);
  assert.equal(core.roundUp(200n, 100n), 200n);
});
