// The shared trending score (lib/trendScore.ts): volume and turnover against market cap,
// holders and activity, wash/few-wallet gates, unknown never scored as zero.
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

// lib/ modules import siblings without an extension (the app's bundler resolves them).
registerHooks({ resolve(specifier, context, nextResolve) {
  if (/^\.\/(format|devWallets)$/.test(specifier) && context.parentURL?.includes("/lib/")) return nextResolve(`${specifier}.ts`, context);
  return nextResolve(specifier, context);
} });
const { trendScore, compareTrend, walletMix, trendInputOf } = await import("../lib/trendScore.ts");
const { sortTokens, launchMcapFrom } = await import("../lib/tokenStats.ts");

const NOW = 1_800_000_000;
const base = {
  vol24hUsd: 150_000, vol1hUsd: 8_000, mcapUsd: 300_000, liquidityUsd: 60_000, holders: 300, newBuyers6h: 15,
  txns24h: 400, traders24h: 90, topTraderShare: 0.08, roundTripShare: 0.2, lastTradeAt: NOW - 60, devHoldsBps: 0, topHolderPct: 6,
};
const score = (o = {}) => trendScore({ ...base, ...o }, NOW);

test("a big cap needs real volume: thin turnover loses to a smaller coin that trades", () => {
  const big = score({ mcapUsd: 20_000_000, vol24hUsd: 50_000, vol1hUsd: 1_500, holders: 2_000, liquidityUsd: 900_000 });
  const mid = score();
  assert.ok(big.penalties.some((p) => p.key === "bigCap"), "big cap with 0.25% turnover is gated");
  assert.ok(mid.score > big.score, `mid ${mid.score} should beat big ${big.score}`);
  // the same big cap with real turnover (15% a day) takes the top spot back
  const bigLive = score({ mcapUsd: 20_000_000, vol24hUsd: 3_000_000, vol1hUsd: 150_000, holders: 2_000, liquidityUsd: 900_000, traders24h: 400 });
  assert.ok(!bigLive.penalties.some((p) => p.key === "bigCap"));
  assert.ok(bigLive.score > mid.score, `live big ${bigLive.score} should beat mid ${mid.score}`);
});

test("a small cap cannot top the list on a few trades", () => {
  const tiny = score({ mcapUsd: 20_000, vol24hUsd: 40_000, vol1hUsd: 9_000, traders24h: 2, txns24h: 3, holders: 12 });
  assert.ok(tiny.penalties.some((p) => p.key === "thin"));
  assert.ok(tiny.score < score().score / 2, `tiny ${tiny.score} vs ${score().score}`);
});

test("wash and bundle volume is dampened: one wallet dominating, wallets cycling, volume over depth", () => {
  const clean = score();
  const washed = score({ topTraderShare: 0.9, roundTripShare: 0.95 });
  assert.deepEqual(washed.penalties.map((p) => p.key).sort(), ["cycling", "oneWallet"]);
  assert.ok(washed.score < clean.score * 0.5, `${washed.score} vs ${clean.score}`);
  const shallow = score({ liquidityUsd: 2_000 }); // 75x volume over depth
  assert.ok(shallow.penalties.some((p) => p.key === "depth"));
});

test("unknown is not zero: unread terms drop out, too little read ranks last", () => {
  const unread = score({ holders: null });
  const zero = score({ holders: 0 });
  assert.ok(unread.score > zero.score, "an unread holder count must not score like 0 holders");
  assert.ok(!unread.parts.some((p) => p.key === "holders"));
  const blind = trendScore({ ...Object.fromEntries(Object.keys(base).map((k) => [k, null])), mcapUsd: 5_000_000 }, NOW);
  assert.equal(blind.score, null);
  const list = [{ trend: blind, vol: null, mcap: 5_000_000 }, { trend: score(), vol: 150_000, mcap: 300_000 }];
  assert.equal(list.sort(compareTrend)[0].trend.score, score().score);
  // a failed mcap read (0) is unknown, not a turnover of infinity
  assert.equal(score({ mcapUsd: 0 }).turnover, null);
});

test("the hover line says why", () => {
  assert.equal(score().why, "$150K vol 24h · 300 holders · 0.5× turnover · 90 traders");
  assert.equal(score({ holders: null, mcapUsd: null }).why, "$150K vol 24h · 90 traders");
  assert.match(score({ mcapUsd: 69_000, vol24hUsd: 200 }).why, /<0\.1× turnover/);
});

test("walletMix: distinct traders, top wallet share, cycling share, 24h window only", () => {
  const t = (time, side, base, trader) => ({ time, side, base, trader });
  const m = walletMix([
    t(NOW - 100, "buy", 6, "0xA"), t(NOW - 90, "sell", 4, "0xa"), // A cycles: 10
    t(NOW - 80, "buy", 5, "0xB"), t(NOW - 70, "buy", 5, "0xC"),
    t(NOW - 90_000, "buy", 1000, "0xD"), // outside 24h
  ], NOW);
  assert.equal(m.traders24h, 3);
  assert.equal(m.buyers24h, 3);
  assert.equal(m.sellers24h, 1);
  assert.equal(m.topTraderShare, 0.5);
  assert.equal(m.roundTripShare, 0.5);
  assert.equal(m.lastTradeAt, NOW - 70);
  assert.equal(walletMix([], NOW).topTraderShare, null);
});

test("Discover maps its stats record into the same score, and sorts by it (unknown last)", () => {
  const stats = { volume24hUsd: 150_000, vol1hUsd: 8_000, liquidityUsd: 60_000, holders: 300, newBuyers6h: 15, buys24h: 250, sells24h: 150, buyers24h: 90, lastTradeAt: NOW - 60, devHoldsBps: 0, topHolderPct: 6 };
  const inp = trendInputOf(stats, 300_000);
  assert.equal(inp.txns24h, 400);
  assert.equal(inp.traders24h, 90);
  assert.equal(inp.topTraderShare, null);
  assert.equal(trendInputOf(stats, 0).mcapUsd, null);
  const list = [
    { address: "a", createdAt: 1, mcapUsd: 1, mcapBase: 1, kyc: false, stats: { volume24hUsd: 9e9 }, trend: { score: null } },
    { address: "b", createdAt: 1, mcapUsd: 1, mcapBase: 1, kyc: false, stats: { volume24hUsd: 10 }, trend: { score: 40 } },
    { address: "c", createdAt: 1, mcapUsd: 1, mcapBase: 1, kyc: false, stats: { volume24hUsd: 5 }, trend: { score: 70 } },
  ];
  assert.deepEqual(sortTokens(list, "trending").map((t) => t.address), ["c", "b", "a"]);
});

test("market cap is judged against the launch cap: a coin that never grew gets no cap credit", () => {
  // the same $69K cap: launched at $69K (flat) vs launched at $3K (23x)
  const flat = score({ mcapUsd: 69_000, launchMcapUsd: 69_000 });
  const grown = score({ mcapUsd: 69_000, launchMcapUsd: 3_000 });
  const capPart = (r) => r.parts.find((p) => p.key === "mcap");
  assert.equal(capPart(flat).norm, 0);
  assert.equal(capPart(flat).label, "Since launch");
  assert.equal(capPart(grown).norm, 1);
  assert.ok(grown.score > flat.score);
  assert.match(grown.why, /23× since launch/);
  // unknown launch cap: the absolute cap stands in
  assert.equal(capPart(score({ launchMcapUsd: null })).label, "Market cap");
  // the launch cap off a tape: first fill's price × supply, only from a trade that has both legs
  const tape = [
    { time: 200, side: "buy", base: 2, tokens: 1_000_000, trader: "a" },
    { time: 100, side: "buy", base: 1, tokens: 1_000_000, trader: "b" }, // first fill: 1e-6 per token
    { time: 50, side: "buy", base: 0, tokens: 0, trader: "c" },
  ];
  assert.equal(launchMcapFrom(tape), 1_000);
  assert.equal(launchMcapFrom([]), null);
});
