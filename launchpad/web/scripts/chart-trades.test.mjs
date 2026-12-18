// The token's own trades on its chart, every chain (lib/chartTrades + lib/chartAdapters): each chain's
// real trade shape -> candles on every timeframe, folded into an indexer's lagging candles, markers.
// Production bugs these pin (2026-10-16, "the trades are not shown on the chart, for all blockchains"):
//   - an indexer's candles (GeckoTerminal) were drawn ALONE once they answered, fetched once per page
//     view: every trade newer than the indexer, and every trade after the page opened, was missing;
//   - same-second trades were nudged one second apart (a 200-wallet bundle -> 200 fake seconds, three
//     1m candles that never traded);
//   - a newest-first source (the Arc v4 sweep, the STARKPad curve) collapsed the whole tape into one bar;
//   - the terminal's tape trailed the indexer; the chain's newest swaps are now unioned in.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const CT = await import("../lib/chartTrades.ts");
const AD = await import("../lib/chartAdapters.ts");
const T = await import("../lib/server/terminal.ts");

const TFS = [0, 60, 300, 900, 3600, 14400, 86400];
const T0 = 1_792_180_800; // 2026-10-16 (a day boundary: 1d candles split nowhere odd)

/** Every check the browser check runs, on one candle set. */
function assertChart(bars, trades, interval, label) {
  const bad = CT.tradesOutsideCandles(bars, trades, interval);
  assert.equal(bad.length, 0, `${label}: ${bad.length} trade(s) outside their candle, first ${JSON.stringify(bad[0])}`);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    assert.ok(b.low <= Math.min(b.open, b.close) + 1e-15 && b.high >= Math.max(b.open, b.close) - 1e-15, `${label}: OHLC of ${b.time}`);
    if (i) {
      assert.ok(b.time > bars[i - 1].time, `${label}: sorted, unique`);
      assert.ok(Math.abs(b.open - bars[i - 1].close) <= Math.abs(b.open) * 1e-12, `${label}: ${b.time} opens at the previous close`);
    }
    if (interval > 0) assert.equal(b.time % interval, 0, `${label}: on the ${interval}s grid`);
  }
  // each candle holding trades closes at its last trade (no collapsed candles)
  if (interval > 0) {
    const lastIn = new Map();
    for (const t of CT.normalizeTrades(trades)) lastIn.set(Math.floor(t.time / interval) * interval, t.price);
    for (const [time, p] of lastIn) assert.equal(bars.find((b) => b.time === time).close, p, `${label}: ${time} closes at its last trade`);
  }
}

/** What PriceChart draws for one timeframe: an indexer's candles with the trades folded in, else the trades. */
const draw = (trades, interval, ext) => (ext && interval ? CT.mergeTrades(ext, trades, interval) : CT.tradesToCandles(trades, interval));

/** A random walk of trades: `n` over `span` seconds ending at `end`. */
function walk(n, span, end, p0 = 1e-6, seed = 7) {
  let x = seed, p = p0;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const out = [];
  for (let i = 0; i < n; i++) {
    p *= 1 + (rnd() - 0.48) * 0.08;
    out.push({ time: Math.round(end - span + (span * i) / n + rnd() * 3), side: rnd() > 0.45 ? "buy" : "sell", price: p, value: 1 + rnd() * 500, valueUsd: 1 + rnd() * 500, trader: `0x${(i % 7).toString(16).padStart(40, "a")}`, txHash: `0x${i}` });
  }
  return out;
}

/** An indexer's candles covering trades up to `lagSec` before the newest one (its lag). */
function indexerCandles(trades, interval, lagSec) {
  const newest = Math.max(...trades.map((t) => t.time));
  const seen = trades.filter((t) => t.time <= newest - lagSec);
  // (the indexer's own view of the price, a little off the trades: it averages several pools)
  return CT.tradesToCandles(seen.map((t) => ({ ...t, price: t.price * 1.003 })), interval).map((c) => ({ ...c, high: c.high * 1.02, low: c.low * 0.98 }));
}

test("ticks keep each trade's exact second: a 200-wallet bundle in one block is one second, not 200", () => {
  const bundle = Array.from({ length: 200 }, (_, i) => ({ time: T0 + 30, side: "buy", price: 1e-6 * (1 + i / 1000), value: 1 }));
  const ticks = CT.tradesToTicks(bundle);
  assert.ok(ticks.every((t) => t.time === T0 + 30));
  for (const iv of [60, 300]) {
    const c = CT.tradesToCandles(bundle, iv);
    assert.equal(c.length, 1, `${iv}s: one candle`);
    assertChart(c, bundle, iv, `bundle ${iv}s`);
  }
});

test("newest-first sources (Arc v4 sweep, STARKPad curve) are drawn oldest first, never collapsed", () => {
  const asc = walk(50, 3600, T0 + 3600);
  const desc = [...asc].reverse();
  assert.deepEqual(CT.normalizeTrades(desc).map((t) => t.time), CT.normalizeTrades(asc).map((t) => t.time));
  for (const iv of TFS) assertChart(CT.tradesToCandles(desc, iv), desc, iv, `desc ${iv}`);
  // invalid trades (no price, no time) are dropped, not drawn at zero
  assert.equal(CT.normalizeTrades([{ time: T0, price: 0, side: "buy", value: 1 }, { time: 0, price: 1, side: "buy", value: 1 }, { time: T0, price: NaN, side: "buy", value: 1 }]).length, 0);
});

test("EVM (GeckoTerminal lags): every trade inside its candle on every timeframe, the newest candles from the trades", () => {
  // the house Trade shape (/api/token/<a>/trades), priced in USDC on Arc / WBNB on BSC
  const raw = walk(400, 6 * 3600, T0 + 6 * 3600).map((t, i) => ({ time: t.time, side: t.side, priceBase: t.price, baseAmount: t.value, tokenAmount: t.value / t.price, trader: t.trader, txHash: `0x${i}` }));
  for (const [chain, rate] of [["arc-mainnet", 1], ["bsc-mainnet", 600], ["base-mainnet", 2500], ["monad-mainnet", 0.05], ["robinhood", 2500], ["zksync-mainnet", 2500]]) {
    const trades = AD.fromPadTrades(raw, rate, rate);
    for (const iv of TFS.filter(Boolean)) {
      const ext = indexerCandles(trades, iv, 15 * 60); // GT 15 minutes behind the chain
      const bars = draw(trades, iv, ext);
      assertChart(bars, trades, iv, `${chain} ${iv}s`);
      const newest = CT.normalizeTrades(trades).at(-1);
      assert.equal(bars.at(-1).time, Math.floor(newest.time / iv) * iv, `${chain} ${iv}s: the last candle holds the newest trade`);
      assert.equal(bars.at(-1).close, newest.price);
    }
  }
});

test("an indexer that labels candles off the grid gets no twin candles", () => {
  const trades = walk(30, 1800, T0 + 1800);
  const ext = CT.tradesToCandles(trades, 300).map((c) => ({ ...c, time: c.time + 7 })); // 7 s off
  const bars = draw(trades, 300, ext);
  assertChart(bars, trades, 300, "off-grid");
  assert.ok(bars.length <= ext.length + 1);
});

test("Starknet (Ekubo history + fills, STARKPad curve): the terminal tape and the curve pad's events", () => {
  const term = walk(120, 4 * 3600, T0 + 4 * 3600, 5.6e-5).map((t) => ({ time: t.time, side: t.side, priceUsd: t.price, valueUsd: t.value, tokenAmount: t.value / t.price, trader: t.trader, txHash: t.txHash }));
  const trades = AD.fromTerminalTrades(term);
  for (const iv of TFS.filter(Boolean)) assertChart(draw(trades, iv, indexerCandles(trades, iv, 600)), trades, iv, `starknet ${iv}`);
  // the curve answers newest first, STRK in wei and tokens with 6 decimals
  const curve = walk(60, 3600, T0 + 3600, 2e-6).reverse().map((t, i) => ({ tx: `0x${i}`, block: i, time: t.time, user: "0x01", recipient: "0x02", isBuy: t.side === "buy", quote: String(BigInt(Math.round(t.value * 1e6)) * 10n ** 12n), tokens: "1000000", priceQuote: t.price }));
  const ct = AD.fromCurveTrades(curve, 0.0732, 0.0732);
  assert.equal(ct[0].trader, curve[0].isBuy ? "0x02" : "0x01", "a buy is the recipient's, a sell the seller's");
  for (const iv of TFS) assertChart(CT.tradesToCandles(ct, iv), ct, iv, `curve ${iv}`);
});

test("Sui / Aptos testnet, NEAR, Stellar, Tron: trades alone make every timeframe", () => {
  // Sui/Aptos markets answer the house Trade shape (lib/server/moveRead.ts moveTrades), in SUI/APT
  const move = walk(80, 2 * 86400, T0 + 2 * 86400).map((t, i) => ({ time: t.time, side: t.side, priceBase: t.price, baseAmount: t.value, tokenAmount: 1, trader: t.trader, txHash: `0x${i}` }));
  const mt = AD.fromPadTrades(move, 1, 0);
  for (const iv of TFS) assertChart(CT.tradesToCandles(mt, iv), mt, iv, `move ${iv}`);
  // NEAR: bigint yocto amounts, a 200-trade bundle in one block, seq order
  const near = [];
  for (let i = 0; i < 260; i++) {
    const vN = 30n * 10n ** 24n + BigInt(i) * 10n ** 22n;
    near.push({ token: "b.pad-near.testnet", seq: i, tsMs: (T0 + (i < 200 ? 10 : 10 + (i - 199) * 90)) * 1000 + (i % 7), trader: `w${i % 9}.testnet`, isBuy: i % 5 !== 0, near: 10n ** 23n, tokens: 10n ** 9n, fee: 0n, premium: 0n, vN, vT: 1_073_000_000_000_000n - BigInt(i) * 10n ** 9n, soldOut: false });
  }
  const nt = AD.fromNearTrades([...near].reverse(), 3.1, 3.1);
  assert.equal(nt.filter((t) => t.time === T0 + 10).length, 200, "the bundle keeps its one second");
  for (const iv of TFS) assertChart(CT.tradesToCandles(nt, iv), nt, iv, `near ${iv}`);
  // Stellar: stroops, price = vN / vT
  const stl = walk(40, 3600, T0 + 3600).map((t, i) => ({ ts: t.time, tx: `h${i}`, trader: "GABC", isBuy: t.side === "buy", xlm: String(Math.round(t.value * 1e7)), tokens: "10000000", vN: String(Math.round(t.price * 1e15)), vT: "1000000000000000" }));
  const st = AD.fromStellarTrades(stl, 0.3, 0.3);
  for (const iv of TFS) assertChart(CT.tradesToCandles(st, iv), st, iv, `stellar ${iv}`);
  // Tron: sun / wei bigints
  const trn = walk(40, 3600, T0 + 3600).map((t, i) => ({ trader: "TXYZ", isBuy: t.side === "buy", baseAmount: BigInt(Math.round(t.value * 1e6)), tokenAmount: 10n ** 18n, timestamp: t.time, txid: `t${i}`, priceTrx: t.price }));
  const tt = AD.fromTronTrades(trn, 0.34, 0.34);
  for (const iv of TFS) assertChart(CT.tradesToCandles(tt, iv), tt, iv, `tron ${iv}`);
});

test("a live trade lands in the current candle (one poll later the chart holds it)", () => {
  const trades = walk(100, 3600, T0 + 3600);
  for (const iv of [60, 300, 900]) {
    const ext = indexerCandles(trades, iv, 0);
    const next = { time: T0 + 3600 + 5, side: "sell", price: trades.at(-1).price * 0.7, value: 42, valueUsd: 42 };
    const bars = draw([...trades, next], iv, ext);
    assertChart(bars, [...trades, next], iv, `live ${iv}`);
    assert.equal(bars.at(-1).close, next.price);
    assert.ok(bars.at(-1).low <= next.price);
  }
});

test("markers: one per candle and side, the dev's apart (dev sells flagged), sized by USD value", () => {
  const dev = "0x00000000000000000000000000000000000000De";
  const trades = [
    { time: T0 + 5, side: "buy", price: 1, value: 10, valueUsd: 10, trader: "0xaa" },
    { time: T0 + 20, side: "buy", price: 1.1, value: 1000, valueUsd: 1000, trader: "0xbb" },
    { time: T0 + 30, side: "sell", price: 1.05, value: 50, valueUsd: 50, trader: dev },
    { time: T0 + 70, side: "buy", price: 1.2, value: 5, valueUsd: 5, trader: dev.toLowerCase() },
  ];
  const bars = CT.tradesToCandles(trades, 60);
  const devs = new Set(["0xde"]); // (canonical, as lib/devWallets devSet hands it over)
  const g = CT.markerGroups(trades, bars, 60, devs);
  assert.deepEqual(g.map((x) => [x.time - T0, x.side, x.dev, x.count]), [[0, "buy", false, 2], [0, "sell", true, 1], [60, "buy", true, 1]]);
  assert.equal(g[0].valueUsd, 1010);
  assert.equal(g[0].trades[0].time, T0 + 20, "newest first in the tooltip");
  // a Starknet felt with leading zeros is the same dev
  assert.equal(CT.markerGroups([{ ...trades[2], trader: "0x000de" }], bars, 60, new Set(["0xde"]))[0].dev, true);
  // a trade outside every drawn bar is not pinned to the last one
  assert.equal(CT.markerGroups([{ time: T0 + 900, side: "buy", price: 1, value: 1 }], bars, 60, null).length, 0);
  // size: monotonic in USD, bounded to the chart's marker scale
  const s = [1, 10, 100, 1e3, 1e4, 1e6].map((v) => CT.markerSize(v, 0, 0));
  for (let i = 1; i < s.length; i++) assert.ok(s[i] >= s[i - 1]);
  assert.ok(s[0] >= 0.6 && s.at(-1) <= 2.6);
  assert.ok(CT.markerSize(0, 50, 100) > CT.markerSize(0, 5, 100), "no USD value: by share of the largest");
});

test("tradesOutsideCandles catches a trade the chart does not hold", () => {
  const trades = walk(20, 600, T0 + 600);
  const bars = CT.tradesToCandles(trades, 60);
  assert.equal(CT.tradesOutsideCandles(bars, trades, 60).length, 0);
  const lagging = indexerCandles(trades, 60, 300); // the indexer alone, as the chart used to draw it
  assert.ok(CT.tradesOutsideCandles(lagging, trades, 60).length > 0, "the old GT-only chart fails the check");
});

test("terminal tape: the indexer's trades plus the chain's newest swaps, on-chain wins the tx both report", () => {
  const idx = [
    { time: 100, side: "buy", priceUsd: 1, tokenAmount: 1, quoteAmount: 1, valueUsd: 1, trader: "0x1", txHash: "0xAA" },
    { time: 200, side: "sell", priceUsd: 1, tokenAmount: 1, quoteAmount: 1, valueUsd: 1, trader: "0x2", txHash: "0xbb" },
  ];
  const live = [
    { time: 201, side: "sell", priceUsd: 1.01, tokenAmount: 1, quoteAmount: 1, valueUsd: 1, trader: "0x2", txHash: "0xBB" },
    { time: 260, side: "buy", priceUsd: 1.2, tokenAmount: 1, quoteAmount: 1, valueUsd: 1, trader: "0x3", txHash: "0xcc" },
  ];
  const u = T.unionTrades(idx, live);
  assert.deepEqual(u.map((t) => [t.time, t.txHash]), [[100, "0xAA"], [201, "0xBB"], [260, "0xcc"]]);
  assert.equal(T.unionTrades(idx, []), idx);
});

test("terminal sweep clock: real headers, not one straight line from the oldest log to the head", async () => {
  // a chain whose block time is not constant: 0.5 s blocks for 1000 blocks, then idle 60 s blocks
  const tsOf = (b) => (b <= 1000n ? 1_000_000 + Math.floor(Number(b) / 2) : 1_000_500 + Number(b - 1000n) * 60);
  let calls = 0;
  const pub = { getBlock: async ({ blockNumber }) => { calls++; return { timestamp: BigInt(tsOf(blockNumber)) }; } };
  const few = [10n, 500n, 990n, 1005n];
  const exact = await T.blockClock(pub, few, 1100n);
  for (const b of few) assert.equal(exact(b), tsOf(b), "up to 24 blocks: exact");
  const many = Array.from({ length: 300 }, (_, i) => BigInt(i * 3 + 200));
  calls = 0;
  const clock = await T.blockClock(pub, many, 1100n);
  assert.ok(calls <= 37, `${calls} headers`);
  for (const b of many.slice(-24)) assert.equal(clock(b), tsOf(b), "the newest 24 blocks: exact");
  // the old straight line (oldest log -> head) vs the anchored clock, worst case over the logs
  const lin = (b) => tsOf(200n) + ((tsOf(1100n) - tsOf(200n)) * Number(b - 200n)) / 900;
  const worst = (f) => Math.max(...many.map((b) => Math.abs(f(b) - tsOf(b))));
  assert.ok(worst(lin) > 1500, `the straight line was ${worst(lin)} s off`);
  assert.ok(worst(clock) * 2 < worst(lin), `anchored: ${worst(clock)} s off at worst vs the line's ${worst(lin)}`);
});
