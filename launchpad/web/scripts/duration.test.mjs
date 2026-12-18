// Lock / vesting duration dropdown maths (lib/duration.ts, components/DurationSelect.tsx).
import test from "node:test";
import assert from "node:assert/strict";

const d = await import("../lib/duration.ts");
const DAY = 86_400;
// 2026-12-06 15:30:00 UTC
const NOW = Date.UTC(2026, 11, 6, 15, 30) / 1000;

test("presets turn into exact seconds", () => {
  for (const [days, sec] of [[7, 604_800], [30, 2_592_000], [90, 7_776_000], [180, 15_552_000], [365, 31_536_000], [730, 63_072_000]]) {
    const r = d.resolveDuration({ kind: "preset", days }, { baseSec: NOW });
    assert.equal(r.seconds, sec);
    assert.equal(r.unlockAt, NOW + sec);
  }
  assert.equal(d.resolveDuration({ kind: "custom-days", days: "45" }, { baseSec: 0 }).seconds, 45 * DAY);
  assert.ok(Number.isNaN(d.resolveDuration({ kind: "custom-days", days: "" }, { baseSec: 0 }).seconds));
  assert.ok(Number.isNaN(d.resolveDuration({ kind: "custom-days", days: "1e3" }, { baseSec: 0 }).seconds));
});

test("utc-midnight presets are never shorter than the period, and land on UTC midnight", () => {
  const r = d.resolveDuration({ kind: "preset", days: 7 }, { baseSec: NOW, presetAt: "utc-midnight" });
  assert.equal(r.unlockAt % DAY, 0);
  assert.ok(r.unlockAt >= NOW + 7 * DAY && r.unlockAt < NOW + 8 * DAY);
  assert.equal(d.isoDay(r.unlockAt), "2026-12-14");
  // exactly on midnight: no extra day
  const mid = Date.UTC(2026, 11, 6) / 1000;
  assert.equal(d.resolveDuration({ kind: "preset", days: 7 }, { baseSec: mid, presetAt: "utc-midnight" }).unlockAt, mid + 7 * DAY);
});

test("custom date is that day's UTC midnight, exactly as the old date field", () => {
  const r = d.resolveDuration({ kind: "custom-date", date: "2027-03-06" }, { baseSec: NOW });
  assert.equal(r.unlockAt, Math.floor(Date.parse("2027-03-06T00:00:00Z") / 1000));
  assert.equal(d.fmtUnlockDay(r.unlockAt), "6 Mar 2027");
  assert.equal(d.resolveDuration({ kind: "custom-date", date: "" }, { baseSec: NOW }).unlockAt, 0);
  assert.equal(d.fmtUnlockDay(0), "-");
});

test("minimums and maximums hide presets and refuse custom values", () => {
  const vals = (r) => d.durationOptions(r).map((o) => o.value);
  assert.deepEqual(vals({ minDays: 90, custom: "days" }), ["d90", "d180", "d365", "d730", "custom"]);
  assert.deepEqual(vals({ maxDays: 90, allowNone: true, presets: d.CLIFF_PRESETS }), ["d0", "d7", "d14", "d30", "d90"]);
  assert.deepEqual(vals({ forever: true, custom: "date" }), ["d7", "d30", "d90", "d180", "d365", "d730", "forever", "custom"]);
  assert.ok(!vals({ minDays: 1, allowNone: true }).includes("d0"));
  const o = { baseSec: NOW };
  assert.equal(d.durationProblem({ kind: "custom-days", days: "30" }, { minDays: 90 }, o), "At least 3 months.");
  assert.equal(d.durationProblem({ kind: "custom-days", days: "200" }, { maxDays: 180 }, o), "At most 6 months.");
  assert.equal(d.durationProblem({ kind: "custom-days", days: "90" }, { minDays: 90 }, o), "");
  assert.equal(d.durationProblem({ kind: "custom-days", days: "0" }, {}, o), "Pick a time above zero.");
  assert.equal(d.durationProblem({ kind: "preset", days: 0 }, { allowNone: true }, o), "");
  assert.equal(d.durationProblem({ kind: "custom-date", date: "2026-12-01" }, {}, o), "The date has to be in the future.");
  assert.equal(d.durationProblem({ kind: "forever" }, { minDays: 90 }, o), "");
});

test("switching to custom carries the visible preset over, and stored days map back", () => {
  assert.deepEqual(d.valueFromOption("custom", { kind: "preset", days: 30 }, "days", NOW), { kind: "custom-days", days: "30" });
  assert.deepEqual(d.valueFromOption("custom", { kind: "preset", days: 7 }, "date", NOW), { kind: "custom-date", date: "2026-12-14" });
  assert.deepEqual(d.valueFromOption("d365", { kind: "custom-days", days: "3" }, "days", NOW), { kind: "preset", days: 365 });
  assert.deepEqual(d.valueFromDays(90, {}), { kind: "preset", days: 90 });
  assert.deepEqual(d.valueFromDays(45, {}), { kind: "custom-days", days: "45" });
  assert.equal(d.daysText({ kind: "preset", days: 0 }), "0");
  assert.equal(d.daysText({ kind: "custom-days", days: " 12 " }), "12");
});

test("labels are plain words, no emojis", () => {
  assert.deepEqual([7, 30, 90, 180, 365, 730, 0, 45].map(d.durationLabel), ["1 week", "1 month", "3 months", "6 months", "1 year", "2 years", "None", "45 days"]);
});
