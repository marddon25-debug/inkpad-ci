// The weekly referral race, the pure rules (lib/starknet/referralRace.ts): where a week ends, who is ranked, who is paid.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const R = await import("../lib/starknet/referralRace.ts");

test("a week ends Sunday 20:00 UTC", () => {
  const end = Date.UTC(2026, 11, 20, 20, 0, 0); // Sunday 20 Dec 2026
  assert.equal(new Date(end).getUTCDay(), 0);
  const wk = R.raceWeek(end - 1);
  assert.equal(R.raceWeekEnd(wk), end);
  assert.equal(R.raceWeek(end), wk + 1);
  assert.equal(R.raceWeekStart(wk), Date.UTC(2026, 11, 13, 20, 0, 0));
  assert.equal(R.raceWeek(Date.UTC(2026, 11, 14, 23, 0, 0)), wk);
});

test("points: one per wallet joined, a dollar bonus that never exceeds the joins", () => {
  assert.equal(R.racePoints(0, 500), 0); // trading alone is not on the board
  assert.equal(R.racePoints(5, 0), 5);
  assert.equal(R.racePoints(5, 2.9), 7);
  assert.equal(R.racePoints(5, 5000), 10); // bonus capped at the join points
  assert.equal(R.racePoints(5, NaN), 5);
  assert.equal(R.raceBonus(3, -1), 0);
});

test("ranking: by points, then joins, then dollars; three prizes", () => {
  const rows = R.rankRace([
    { code: "a", joined: 0, usd: 900 }, // no joins: not ranked
    { code: "b", joined: 10, usd: 0 }, // 10
    { code: "c", joined: 6, usd: 100 }, // 12
    { code: "d", joined: 8, usd: 2 }, // 10, fewer joins than b
    { code: "e", joined: 1, usd: NaN }, // 1
    { code: "f", joined: 8, usd: 2.5 }, // 10, same joins as d, more dollars
  ]);
  assert.deepEqual(rows.map((r) => r.code), ["c", "b", "f", "d", "e"]);
  assert.deepEqual(rows.map((r) => r.points), [12, 10, 10, 10, 1]);
  assert.deepEqual(rows.map((r) => r.prizeUsd), [250, 150, 100, 0, 0]);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3, 4, 5]);
  assert.equal(rows[4].usd, 0);
  assert.equal(R.RACE_TOTAL_USD, 500);
});

test("the board never shows a whole address; the clock reads plainly", () => {
  const code = "0x0150113cc96960219410032dbf24e7fdb7f522818541a03f5c62178a292c44f0";
  assert.equal(R.raceCodeLabel(code), "0x0150…44f0");
  assert.equal(R.raceCountdown(1000 + 2 * 86_400_000 + 5 * 3_600_000, 1000), "2 d 5 h");
  assert.equal(R.raceCountdown(1000 + 5 * 3_600_000 + 12 * 60_000, 1000), "5 h 12 m");
  assert.equal(R.raceCountdown(1000 + 20_000, 1000), "1 m");
  assert.equal(R.raceCountdown(1000, 2000), "ended");
});
