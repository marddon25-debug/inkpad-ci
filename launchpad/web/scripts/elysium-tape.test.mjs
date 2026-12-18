import assert from "node:assert/strict";
import { test } from "node:test";
import { elysiumTapeKey, foldLive, pickElysiumTrades, toTapeTrade } from "../lib/elysium/tape.ts";

const tx = "0x" + "ab".repeat(32);
const row = [1000, 1, 2, 500, 0.004, tx, 7, "pool", "0x1111111111111111111111111111111111111111"];

test("an indexer trade maps to the tape shape, trader included (empty until the indexer fills it)", () => {
  // `pool` (index 7): the chart prices by the token's main pool only (2026-11-09, wicks from a thin pool)
  assert.deepEqual(toTapeTrade(row), { time: 1000, side: "buy", priceBase: 0.004, baseAmount: 2, tokenAmount: 500, trader: row[8], txHash: tx, block: 7, logIndex: undefined, pool: row[7] || undefined });
  assert.equal(toTapeTrade([...row, 12]).logIndex, 12);
  assert.equal(toTapeTrade(row.slice(0, 8)).trader, "");
  assert.equal(pickElysiumTrades({ trades: [row] })?.length, 1);
  assert.equal(pickElysiumTrades({ error: "x" }), null);
});

test("the tape key does not change when the trader fills in (no duplicate row)", () => {
  assert.equal(elysiumTapeKey(toTapeTrade(row)), elysiumTapeKey(toTapeTrade(row.slice(0, 8))));
});

test("live trades move the last candle and open new ones; older trades are left alone", () => {
  const cs = [{ time: 600, open: 1, high: 1, low: 1, close: 1, volume: 0 }, { time: 900, open: 1, high: 2, low: 1, close: 2, volume: 5 }];
  const t = (time, price, hype = 1) => ({ time, side: "buy", priceBase: price, baseAmount: hype, tokenAmount: 1, trader: "", txHash: tx });
  const out = foldLive(cs, 300, [t(800, 9), t(1000, 3), t(1250, 1.5)], 1);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], cs[0]);
  assert.deepEqual(out[1], { time: 900, open: 1, high: 3, low: 1, close: 3, volume: 6 });
  assert.deepEqual(out[2], { time: 1200, open: 3, high: 3, low: 1.5, close: 1.5, volume: 1 });
  assert.equal(foldLive(cs, 300, [], 1), cs);
  assert.equal(foldLive([], 300, [t(1000, 3)], 1).length, 0);
});

test("history merge: one row per tx + log index, newest first, a filled trader wins; filters", async () => {
  const { mergeTape, filterTape } = await import("../lib/elysium/tape.ts");
  const r = (time, logIndex, side = "buy", trader = "") => ({ time, side, priceBase: 1, baseAmount: 1, tokenAmount: 1, trader, txHash: tx, block: time, logIndex });
  const live = [r(30, 1, "buy", "0xaa"), r(30, 2, "sell", "0xbb"), r(20, 0)];
  const older = [r(20, 0, "buy", "0xcc"), r(10, 5, "sell")];
  const m = mergeTape(live, older);
  assert.deepEqual(m.map((x) => `${x.time}:${x.logIndex}`), ["30:2", "30:1", "20:0", "10:5"]);
  assert.equal(m.find((x) => x.time === 20).trader, "0xcc");
  assert.equal(filterTape(m, "sell", new Set()).length, 2);
  assert.deepEqual(filterTape(m, "mine", new Set(["0xaa", "0xcc"])).map((x) => x.trader), ["0xaa", "0xcc"]);
  assert.equal(filterTape(m, "all", new Set()), m);
});

test("the live fold adds only trades after the candles' newest block (no double count), priced by the main pool only", () => {
  // elyspad-api /api/candles `upto` (2026-11-10): its candles hold every trade up to that block
  const cs = [{ time: 900, open: 1, high: 2, low: 1, close: 2, volume: 5 }];
  const t = (time, price, block, pool, hype = 1) => ({ time, side: "buy", priceBase: price, baseAmount: hype, tokenAmount: 1, trader: "", txHash: tx, block, logIndex: 0, pool });
  const tape = [t(950, 2, 40, "main", 5), t(1000, 3, 41, "main"), t(1010, 40, 42, "thin", 0.5), t(1250, 1.5, 43, "main")];
  const out = foldLive(cs, 300, tape, 1, { upto: 40, pool: "MAIN" });
  assert.deepEqual(out, [{ time: 900, open: 1, high: 3, low: 1, close: 3, volume: 6.5 }, { time: 1200, open: 3, high: 3, low: 1.5, close: 1.5, volume: 1 }]);
  assert.ok(out.every((c) => c.high < 40), "a thin pool's trade never draws a wick");
  // an older answer without `upto` folds as before (time only)
  assert.equal(foldLive(cs, 300, tape, 1).length, 2);
});

test("the token page wires it: candle pages, upto and the price pool into the fold, at one HYPE price", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../components/elysium/ElysiumMarket.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("o[tf] = foldLive(usd, CHART_TF[tf] ?? 300, allTape, k, { upto: ohlcvUpto[tf], pool: pricePool });"));
  assert.ok(src.includes("setOhlcvUpto("));
});
