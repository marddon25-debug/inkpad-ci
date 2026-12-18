// Big trades (lib/bigTrades.ts): the one rule the chart, the tape and the Biggest panel share.
// An unknown USD value is never big and never passes a $ filter.
import assert from "node:assert/strict";
import test from "node:test";
import { BIG_TRADE_USD, isBigTrade, knownUsd, filterTrades, biggestTrades, NO_FILTER } from "../lib/bigTrades.ts";

const T = (time, side, usd, trader = "0xAbc0000000000000000000000000000000000001") => ({ time, side, usd, tokenAmount: 1, trader, txHash: `0x${time}${side}` });
const usdOf = (t) => t.usd;

test("threshold is $500 and an unknown USD value is never big", () => {
  assert.equal(BIG_TRADE_USD, 500);
  assert.equal(isBigTrade(500), true);
  assert.equal(isBigTrade(499.99), false);
  for (const u of [null, undefined, 0, NaN, Infinity, -800]) assert.equal(isBigTrade(u), false, String(u));
  assert.equal(knownUsd(0), null);
  assert.equal(knownUsd(12), 12);
});

test("filter: side, minimum $ (unknown excluded above 0), wallet substring", () => {
  const rows = [T(1, "buy", 600), T(2, "sell", 700), T(3, "buy", null), T(4, "buy", 50, "0xdead00000000000000000000000000000000beef")];
  assert.equal(filterTrades(rows, NO_FILTER, usdOf).length, 4);
  assert.deepEqual(filterTrades(rows, { ...NO_FILTER, side: "buy" }, usdOf).map((t) => t.time), [1, 3, 4]);
  assert.deepEqual(filterTrades(rows, { ...NO_FILTER, minUsd: 500 }, usdOf).map((t) => t.time), [1, 2]);
  assert.deepEqual(filterTrades(rows, { ...NO_FILTER, wallet: "DEAD" }, usdOf).map((t) => t.time), [4]);
});

test("biggest: per side, inside the window only, largest first, unknown USD skipped", () => {
  const now = 100_000;
  const rows = [T(now - 10, "buy", 900), T(now - 7 * 3600, "buy", 5000), T(now - 3600, "buy", 1200), T(now - 60, "buy", null), T(now - 30, "sell", 3000), T(now - 25 * 3600, "buy", 9999)];
  assert.deepEqual(biggestTrades(rows, "buy", 6 * 3600, now, usdOf).map((x) => x.usd), [1200, 900]);
  assert.deepEqual(biggestTrades(rows, "buy", 24 * 3600, now, usdOf).map((x) => x.usd), [5000, 1200, 900]);
  assert.deepEqual(biggestTrades(rows, "sell", 24 * 3600, now, usdOf).map((x) => x.usd), [3000]);
  assert.equal(biggestTrades(rows, "buy", 24 * 3600, now, usdOf, 1).length, 1);
});
