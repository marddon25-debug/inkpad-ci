// lib/server/tokenCandles.ts: the token chart's history as server-side candles (/api/token/<a>/candles?tf=), folded from
// the same trades as the tape, with a strict asOf boundary so candles + tape never count a trade twice.
import test from "node:test";
import assert from "node:assert/strict";
import { autoCandleTf, candlePage, foldCandles } from "../lib/server/tokenCandles.ts";

const tr = (time, priceBase, baseAmount = 1) => ({ time, side: "buy", priceBase, baseAmount, tokenAmount: 1, trader: "0x", txHash: `0x${time}`, venue: "pool" });

test("candles are tf-aligned, ascending, unique; OHLC in trade order; empty buckets left out", () => {
  const trades = [tr(1000, 5, 2), tr(1010, 7, 1), tr(1030, 4, 3), tr(1100, 6, 1), tr(1300, 9, 2)];
  assert.deepEqual(foldCandles(trades, 60, 10_000), [
    { time: 960, open: 5, high: 7, low: 5, close: 7, volume: 3 },
    { time: 1020, open: 4, high: 4, low: 4, close: 4, volume: 3 },
    { time: 1080, open: 6, high: 6, low: 6, close: 6, volume: 1 },
    { time: 1260, open: 9, high: 9, low: 9, close: 9, volume: 2 },
  ]);
});

test("asOf is a strict boundary: candles fold time < asOf only, so tape trades >= asOf complete the series once", () => {
  const trades = [tr(100, 1, 1), tr(150, 2, 1), tr(200, 3, 1), tr(250, 4, 1)];
  const asOf = 200;
  const candleVol = foldCandles(trades, 60, asOf).reduce((a, c) => a + c.volume, 0);
  const tapeVol = trades.filter((t) => t.time >= asOf).reduce((a, t) => a + t.baseAmount, 0);
  assert.equal(candleVol + tapeVol, trades.length, "every trade counted exactly once");
  assert.ok(foldCandles(trades, 60, asOf).every((c) => c.time < asOf));
});

test("a trade without a price is skipped, never a zero candle", () => {
  assert.deepEqual(foldCandles([tr(60, 0), tr(61, 2)], 60, 1e9), [{ time: 60, open: 2, high: 2, low: 2, close: 2, volume: 1 }]);
});

test("the automatic timeframe is PriceChart's rule: finest filled tf whose span fits ~200 bars, else coarsest filled, else tick", () => {
  // 3 trades over 10 minutes: 1m fills (3 bars, span 600 >= 120) and 600/60+1 = 11 <= 200
  assert.equal(autoCandleTf([tr(0, 1), tr(300, 1), tr(600, 1)]), "1m");
  // 55 trades spread over 4 days: 1m would be ~5,760 flat bars; 1h is 97 <= 200
  const four = Array.from({ length: 55 }, (_, i) => tr(i * Math.floor((4 * 86400) / 54), 1));
  assert.equal(autoCandleTf(four), "1h");
  assert.equal(autoCandleTf([tr(0, 1), tr(5, 1)]), "tick", "too few trades to fill any timeframe");
});

test("pages: the newest `limit` buckets before `before`, and whether older ones exist", () => {
  const all = Array.from({ length: 10 }, (_, i) => ({ time: i * 60, open: 1, high: 1, low: 1, close: 1, volume: 1 }));
  assert.deepEqual(candlePage(all, 3, null).candles.map((c) => c.time), [420, 480, 540]);
  assert.equal(candlePage(all, 3, null).more, true);
  assert.deepEqual(candlePage(all, 3, 300).candles.map((c) => c.time), [120, 180, 240]);
  assert.equal(candlePage(all, 20, null).more, false);
});

test("tape window: the last 24 h, never fewer than the newest 200 (a quiet token's tape is never empty), at most limit, oldest first", async () => {
  const { tapeWindow } = await import("../lib/server/tokenCandles.ts");
  const now = 1_000_000;
  const old = Array.from({ length: 500 }, (_, i) => ({ time: 100_000 + i }));
  assert.equal(tapeWindow(old, 2000, now).length, 200, "no trade in 24 h: the newest 200");
  assert.equal(tapeWindow(old, 2000, now)[0].time, 100_300);
  const busy = [...old, ...Array.from({ length: 900 }, (_, i) => ({ time: now - 80_000 + i }))];
  assert.equal(tapeWindow(busy, 2000, now).length, 900, "every trade of the last 24 h");
  assert.equal(tapeWindow(busy, 300, now).length, 300, "capped at limit (the newest)");
  assert.equal(tapeWindow(busy, 300, now).at(-1).time, now - 80_000 + 899);
  const shuffled = [...busy].reverse();
  assert.deepEqual(tapeWindow(shuffled, 2000, now).map((t) => t.time), tapeWindow(busy, 2000, now).map((t) => t.time), "newest-first sources come back oldest first");
  assert.equal(tapeWindow([], 2000, now).length, 0);
});
