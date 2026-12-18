// The trending bar's momentum, copycat de-duplication and safety filter (lib/trendBar.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

const B = await import("../lib/trendBar.ts");
const NOW = 1_800_000_000;
const S = (ago, s, p) => ({ t: NOW - ago, s, p });

test("momentum: score gain and price change over the window, unknown without an old-enough sample", () => {
  const h = [S(3700, 20, 1), S(330, 30, 1.5), S(60, 34, 1.9)];
  assert.deepEqual(B.momentumOf(h, NOW, "5m", { s: 40, p: 2 }), { scoreGain: 10, pricePct: 33.33333333333333 });
  assert.deepEqual(B.momentumOf(h, NOW, "1h", { s: 40, p: 2 }), { scoreGain: 20, pricePct: 100 });
  // only a 2-minute-old sample: no 1h baseline, and no 5m one either (needs >= 4 min)
  assert.deepEqual(B.momentumOf([S(120, 20, 1)], NOW, "5m", { s: 40, p: 2 }), { scoreGain: null, pricePct: null });
  // a baseline far older than the window (1.6x) is not a window baseline
  assert.deepEqual(B.momentumOf([S(20_000, 20, 1)], NOW, "1h", { s: 40, p: 2 }), { scoreGain: null, pricePct: null });
  // unread price (0) or unscored samples stay unknown, not 0
  assert.deepEqual(B.momentumOf([S(3600, null, 0)], NOW, "1h", { s: 40, p: 2 }), { scoreGain: null, pricePct: null });
});

test("rising coins surface early: momentum lifts the rank, clamped; 24h ranks by level", () => {
  const steady = B.rankKey(50, { scoreGain: 0, pricePct: 0 }, "1h");
  const rising = B.rankKey(40, { scoreGain: 15, pricePct: 40 }, "1h");
  assert.ok(rising > steady, `${rising} > ${steady}`);
  assert.equal(B.rankKey(40, { scoreGain: 15, pricePct: 40 }, "24h"), 40);
  assert.equal(B.rankKey(10, { scoreGain: 500, pricePct: 9000 }, "5m"), 10 + 30 + 10); // clamps
  assert.equal(B.rankKey(null, { scoreGain: 5, pricePct: 5 }, "1h"), -Infinity);
  assert.equal(B.rankKey(30, { scoreGain: null, pricePct: null }, "5m"), 30); // unknown momentum: no bonus
  assert.ok(B.isRising(20, { scoreGain: 6, pricePct: null }));
  assert.ok(B.isRising(12, { scoreGain: null, pricePct: 20 }));
  assert.ok(!B.isRising(4, { scoreGain: null, pricePct: 80 }), "a dead coin's blip is not momentum");
  assert.ok(!B.isRising(40, { scoreGain: null, pricePct: null }));
});

test("copycat tickers collapse to the best-ranked contract; ties go to the original (older)", () => {
  const items = [
    { id: "a", symbol: "DUKE", createdAt: 300, key: 50 },
    { id: "b", symbol: "$duke ", createdAt: 100, key: 20 },
    { id: "c", symbol: "PEPE", createdAt: 200, key: 30 },
    { id: "d", symbol: "pepe", createdAt: 100, key: 30 }, // same rank, older: the original wins
    { id: "e", symbol: "", createdAt: 1, key: 1 },
    { id: "f", symbol: "", createdAt: 2, key: 1 },
  ];
  const out = B.dedupeByTicker(items);
  assert.deepEqual(out.map((x) => [x.id, x.copies]), [["a", 1], ["d", 1], ["e", 0], ["f", 0]]);
});

test("honeypot / rug signs keep a token off the bar; unknowns never exclude", () => {
  const ok = { blocklisted: false, taxBps: 300, devSoldPct: 2, liquidityUsd: 5_000, mcapUsd: 50_000, onCurve: false };
  assert.equal(B.excludeReason(ok), null);
  assert.equal(B.excludeReason({ ...ok, blocklisted: true }), "blocklisted");
  assert.equal(B.excludeReason({ ...ok, taxBps: 3_000 }), "honeypot-level tax");
  assert.equal(B.excludeReason({ ...ok, devSoldPct: 60 }), "dev dumped");
  assert.equal(B.excludeReason({ ...ok, liquidityUsd: 1 }), "liquidity pulled");
  assert.equal(B.excludeReason({ ...ok, liquidityUsd: 1, onCurve: true }), null, "a curve has no LP to pull");
  assert.equal(B.excludeReason({ ...ok, devSoldPct: null, liquidityUsd: null }), null);
});

test("history keeps 1-minute samples for 2 h and 30-minute ones to 25 h", () => {
  const h = [];
  for (let m = 0; m < 26 * 60; m += 1) h.push(S(m * 60, 10, 1));
  const p = B.pruneHistory(h, NOW);
  assert.ok(p.every((x) => x.t > NOW - 25 * 3600));
  const recent = p.filter((x) => x.t > NOW - 2 * 3600).length;
  const old = p.length - recent;
  assert.ok(recent >= 119 && recent <= 121, String(recent));
  assert.ok(old >= 45 && old <= 47, String(old));
  assert.deepEqual(p.map((x) => x.t), [...p.map((x) => x.t)].sort((a, b) => a - b));
});
