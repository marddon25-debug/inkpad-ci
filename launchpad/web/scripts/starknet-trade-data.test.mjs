// STARKPad's trading and data layer, offline: auto slippage and the enforced minimum, honest
// liquidity for single-sided launch pools, the header's change windows, the bridge's destination
// check, and the chart/trades merge (the measured production failures each of these fixes).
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
const SW = await import("../lib/server/starknet/swap.ts");
const MK = await import("../lib/server/starknet/market.ts");
const BR = await import("../lib/server/starknet/bridge.ts");
const T = await import("../lib/server/terminal.ts");
const CM = await import("../lib/starknet/chartMerge.ts");

test("auto slippage: majors 0.5-1%, memes from 1.5%, never above 12%, drift and impact raise it", () => {
  assert.equal(SW.autoSlippageBps({ core: true, impactPct: 0, driftBps: 0 }), 50);
  assert.ok(SW.autoSlippageBps({ core: true, impactPct: 0.9, driftBps: 20 }) <= 100);
  assert.equal(SW.autoSlippageBps({ core: false, impactPct: 0, driftBps: 0 }), 150);
  assert.ok(SW.autoSlippageBps({ core: false, impactPct: 10, driftBps: 0 }) > SW.autoSlippageBps({ core: false, impactPct: 1, driftBps: 0 }));
  assert.ok(SW.autoSlippageBps({ core: false, impactPct: 1, driftBps: 100 }) > SW.autoSlippageBps({ core: false, impactPct: 1, driftBps: 0 }));
  assert.equal(SW.autoSlippageBps({ core: false, impactPct: 90, driftBps: 900 }), 1200);
  assert.equal(SW.autoSlippageBps({ core: true, impactPct: 30, driftBps: 0 }), 800); // a huge major trade: impact-sized, not capped at 1%
  // unmeasured impact on a meme is not read as zero
  assert.ok(SW.autoSlippageBps({ core: false, impactPct: null, driftBps: 0 }) > 150);
});

test("the enforced minimum is never 0 for a fill above 0 (dust keeps a real floor)", () => {
  assert.equal(SW.minOut(50n, 150), 49n);
  assert.equal(SW.minOut(1n, 1200), 1n);
  assert.equal(SW.minOut(0n, 100), 0n);
  assert.equal(SW.minOut(10n ** 18n, 100), 99n * 10n ** 16n);
});

test("slippage: 'auto' and missing are accepted, out-of-range numbers are refused before any read", async () => {
  const base = { taker: SW.QUOTE_TAKER, sell: "0x1", buy: "0x2", amount: "1" };
  await assert.rejects(SW.planSwap({ ...base, slippageBps: 5 }), /slippage: 0.1% to 20%, or auto/);
  await assert.rejects(SW.planSwap({ ...base, slippageBps: 2001 }), /slippage/);
  await assert.rejects(SW.planSwap({ ...base, slippageBps: "fast" }), /slippage/);
  // auto goes past the slippage check (it then fails on the fake tokens, not on slippage)
  for (const s of ["auto", undefined]) await assert.rejects(SW.planSwap({ ...base, slippageBps: s, sell: "0x0", buy: "0x0" }), /pick two Starknet tokens/);
});

test("liquidity: a single-sided launch pool counts twice its real quote side, not its unsold supply", () => {
  // measured: WPL "$4,329.81 locked" (= its market cap) with ~$5 of STRK in the pool
  assert.equal(MK.honestLiquidity(4324.8, 5), 10);
  assert.equal(MK.honestLiquidity(4653, 0), 0); // nobody has bought yet
  assert.equal(MK.honestLiquidity(1000, 1000), 2000); // a balanced pool: both sides
  assert.equal(MK.honestLiquidity(10, 1000), 1010); // mostly bought out: both sides at the price
});

test("header windows: a quiet token's 5m/1h/6h change is measured in its quote, not the quote's USD move", () => {
  const now = Math.floor(Date.now() / 1000);
  // last trade 18 h ago at 5.28e-6 USD = 5.28e-5 STRK (STRK $0.10 then); STRK $0.0834 now: USD -16.6%
  const pool = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:0x8a3b:1:1:0";
  const trades = [30, 18].map((h) => ({ time: now - h * 3600, side: "sell", priceUsd: 5.28e-6, valueUsd: 1, tokenAmount: 1000, quoteAmount: 0.0528, pool }));
  const out = { priceUsd: 4.404e-6, priceNative: 5.28e-5, mcapUsd: 0, fdvUsd: 0, liquidityUsd: 0, vol: { m5: 0, h1: 0, h6: 0, h24: 0 }, buys: { m5: 0, h1: 0, h6: 0, h24: 0 }, sells: { m5: 0, h1: 0, h6: 0, h24: 0 }, change: { m5: 0, h1: 0, h6: 0, h24: 0 } };
  T.windowStats(out, trades, 5.28e-5, "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", false);
  for (const k of ["m5", "h1", "h6"]) assert.ok(Math.abs(out.change[k]) < 1e-9, `${k} ${out.change[k]}`);
  assert.ok(out.change.h24 < -16 && out.change.h24 > -17, String(out.change.h24)); // 24 h stays in USD
  assert.equal(out.vol.m5, 0);
  // a trade inside the window counts, and the change runs from the trade before the window
  const t2 = [...trades, { time: now - 60, side: "buy", priceUsd: 5e-6, valueUsd: 7, tokenAmount: 1000, quoteAmount: 0.06, pool: trades[0].pool }];
  const o2 = structuredClone(out);
  T.windowStats(o2, t2, 6e-5, "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", false);
  assert.equal(o2.vol.m5, 7);
  assert.equal(o2.buys.m5, 1);
  assert.ok(Math.abs(o2.change.m5 - (6e-5 / 5.28e-5 - 1) * 100) < 1e-6);
});

test("bridge: Layerswap's swap must pay the destination given, in the network's own form", () => {
  assert.ok(BR.sameDest("0x8ba1f109551bd432803012645ac136ddd64dba72", "0x8ba1f109551bD432803012645Ac136ddd64DBA72", "evm"));
  assert.ok(!BR.sameDest("0x8ba1f109551bd432803012645ac136ddd64dba73", "0x8ba1f109551bD432803012645Ac136ddd64DBA72", "evm"));
  assert.ok(BR.sameDest("0x213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d", "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d", "starknet"));
  assert.ok(!BR.sameDest("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWm", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "solana")); // base58 is case-sensitive
  assert.ok(!BR.sameDest(undefined, "0x8ba1f109551bD432803012645Ac136ddd64DBA72", "evm")); // unverifiable = refused
});

test("chart merge: every fill inside its candle, each candle closes at its last fill, no gap opens", () => {
  const iv = 60;
  const candles = [{ time: 600, open: 1, high: 1.2, low: 0.9, close: 1.1, volume: 1 }, { time: 720, open: 1.1, high: 1.3, low: 1, close: 1.2, volume: 1 }];
  const fills = [{ time: 610, priceUsd: 1.5, valueUsd: 1 }, { time: 655, priceUsd: 0.8, valueUsd: 1 }, { time: 700, priceUsd: 1.05, valueUsd: 1 }, { time: 790, priceUsd: 1.4, valueUsd: 1 }];
  const m = CM.mergeFills(candles, fills, iv);
  for (const f of fills) {
    const c = m.find((x) => x.time === Math.floor(f.time / iv) * iv);
    assert.ok(c && c.low <= f.priceUsd && f.priceUsd <= c.high, `fill ${f.time}`);
  }
  assert.equal(m.find((x) => x.time === 600).close, 0.8);
  assert.equal(m.find((x) => x.time === 660).close, 1.05); // a bucket the history lacks
  assert.equal(m.find((x) => x.time === 780).close, 1.4);
  // volume: every bucket the fills fully cover is their sum (Ekubo's sqrt(k x p) read 3,779 for a
  // bucket whose six trades made 6,179); older buckets keep the history's; the first covered one
  // the larger of the two
  const hist = [480, 540, 600, 660, 720].map((time) => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 50 }));
  const v = CM.mergeFills(hist, [{ time: 601, priceUsd: 1, valueUsd: 70 }, { time: 662, priceUsd: 1, valueUsd: 2 }, { time: 690, priceUsd: 1, valueUsd: 3 }, { time: 790, priceUsd: 1, valueUsd: 4 }], 60);
  assert.deepEqual(v.map((x) => [x.time, x.volume]), [[480, 50], [540, 50], [600, 70], [660, 5], [720, 0], [780, 4]]);
  for (let i = 1; i < m.length; i++) assert.equal(m[i].open, m[i - 1].close);
  // fills in another quote's pool are not drawn on this chart
  const q = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
  const mixed = [{ time: 1, priceUsd: 1, valueUsd: 1, pool: `${q}:0x5:1:1:0` }, { time: 2, priceUsd: 9, valueUsd: 1, pool: "0x3:0x5:1:1:0" }, { time: 3, priceUsd: 1, valueUsd: 1 }];
  assert.deepEqual(CM.fillsForQuote(mixed, q).map((x) => x.time), [1, 3]);
});

test("dust filter: a few fills in a dust pool far off the market never outvote the market's own", () => {
  // measured (STACHE, the board's busiest token): 386 fills in its main pool at ~$5.6e-5 and 6 in two
  // dust pools at 8x and 700x; every main-pool fill was dropped and the page showed no trades
  const main = "0xa:0x4718:1:20000:7", d1 = "0xa:0x4718:2:354892:0", d2 = "0xa:0x4718:3:1000:0";
  const trades = [];
  for (let i = 0; i < 40; i++) trades.push({ time: 1000 + i * 10, side: i % 2 ? "buy" : "sell", priceUsd: 5.6e-5 * (1 + (i % 5) / 50), valueUsd: 100, tokenAmount: 1, quoteAmount: 1, trader: "0x1", txHash: `0x${i}`, pool: main });
  for (let i = 0; i < 5; i++) trades.push({ time: 1395 + i, side: "buy", priceUsd: 0.0398, valueUsd: 15, tokenAmount: 1, quoteAmount: 1, trader: "0x2", txHash: `0xd${i}`, pool: d2 });
  trades.push({ time: 1100, side: "buy", priceUsd: 4.4e-4, valueUsd: 20, tokenAmount: 1, quoteAmount: 1, trader: "0x3", txHash: "0xe", pool: d1 });
  // a side pool trading AT the market stays
  trades.push({ time: 1200, side: "sell", priceUsd: 5.7e-5, valueUsd: 5, tokenAmount: 1, quoteAmount: 1, trader: "0x4", txHash: "0xf", pool: d1 });
  trades.sort((a, b) => a.time - b.time);
  const kept = MK.sane(trades);
  assert.equal(kept.filter((t) => t.pool === main).length, 40);
  assert.equal(kept.filter((t) => t.pool === d2).length, 0);
  assert.deepEqual(kept.filter((t) => t.pool === d1).map((t) => t.txHash), ["0xf"]);
  // one pool only: every fill is the market, a real 10x pump included
  const pump = trades.filter((t) => t.pool === main).map((t, i) => (i > 30 ? { ...t, priceUsd: t.priceUsd * 10 } : t));
  assert.equal(MK.sane(pump).length, 40);
});

test("header windows: a window with no trade shows 0%, never the fee offset or the quote's old USD move", () => {
  const now = Math.floor(Date.now() / 1000);
  const pool = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:0x8a3b:1:1:0";
  // WPL measured: one trade 94.8 h ago; STRK moved since; spot 1% off the last fill (the pool fee)
  const trades = [{ time: now - 94.8 * 3600, side: "buy", priceUsd: 5.3e-6, valueUsd: 9.7, tokenAmount: 1000, quoteAmount: 0.0464, pool }];
  const out = { priceUsd: 4.0e-6, priceNative: 4.6e-5, mcapUsd: 0, fdvUsd: 0, liquidityUsd: 0, vol: { m5: 0, h1: 0, h6: 0, h24: 0 }, buys: { m5: 0, h1: 0, h6: 0, h24: 0 }, sells: { m5: 0, h1: 0, h6: 0, h24: 0 }, change: { m5: 9, h1: 9, h6: 9, h24: 9 } };
  T.windowStats(out, trades, 4.6e-5 * 1.0099, "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", true);
  for (const k of ["m5", "h1", "h6", "h24"]) assert.equal(out.change[k], 0, k);
});
