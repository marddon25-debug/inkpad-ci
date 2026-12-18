// The Move (Sui/Aptos) trending rail, ranked by the site-wide scorer (lib/trendScore.ts) like every
// other chain. Inputs come from what is read for our Move curves: the market cap from the feed and,
// per market, its trade tape (volume, traders, wallet mix, last trade). Liquidity and holders are
// not read here: they go in as null, so trendScore's coverage/confidence applies and `unread` names
// them (the rail prints "-", never $0). A market whose tape could not be read gets nulls for those
// terms too.
import { compareTrend, trendScore, walletMix, type TrendInput } from "@/lib/trendScore";
import type { Trade, TokenSummary } from "@/lib/server/read";
import type { TrendingResult, TrendingToken } from "@/lib/server/trending";

const known = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);

function sparkChangePct(spark: number[]): number {
  const pts = spark.filter((x) => Number.isFinite(x) && x > 0);
  return pts.length < 2 ? 0 : (pts[pts.length - 1] / pts[0] - 1) * 100;
}

export function moveTrendInput(t: TokenSummary, tape: readonly Trade[] | null, nowSec: number): { input: TrendInput; quoteUsd: number; vol24Base: number | null; vol1hBase: number | null; txns: number | null } {
  const quoteUsd = t.mcapBase > 0 && t.mcapUsd > 0 ? t.mcapUsd / t.mcapBase : 0;
  const usd = (b: number | null) => (b !== null && quoteUsd > 0 ? b * quoteUsd : null);
  let vol24Base: number | null = null, vol1hBase: number | null = null, txns: number | null = null;
  let mix: ReturnType<typeof walletMix> | null = null;
  if (tape) {
    vol24Base = 0; vol1hBase = 0; txns = 0;
    for (const x of tape) {
      if (x.time >= nowSec - 86_400 && x.time <= nowSec + 300) { vol24Base += Math.max(0, x.baseAmount); txns++; }
      if (x.time >= nowSec - 3_600 && x.time <= nowSec + 300) vol1hBase += Math.max(0, x.baseAmount);
    }
    mix = walletMix(tape.map((x) => ({ time: x.time, side: x.side, base: x.baseAmount, trader: x.trader })), nowSec);
  }
  return {
    quoteUsd, vol24Base, vol1hBase, txns,
    input: {
      vol24hUsd: usd(vol24Base), vol1hUsd: usd(vol1hBase), mcapUsd: t.mcapUsd > 0 ? t.mcapUsd : null,
      liquidityUsd: null, holders: null, newBuyers6h: null, txns24h: txns,
      traders24h: mix ? mix.traders24h : null, topTraderShare: mix?.topTraderShare ?? null, roundTripShare: mix?.roundTripShare ?? null,
      lastTradeAt: mix ? mix.lastTradeAt : null, devHoldsBps: known(t.devHoldsBps) ? t.devHoldsBps : null, topHolderPct: null,
    },
  };
}

export function moveTrendingFrom(chain: string, list: TokenSummary[], tapes: ReadonlyMap<string, readonly Trade[] | null>, nowSec = Math.floor(Date.now() / 1000)): TrendingResult {
  const rows = list.map((t) => {
    const m = moveTrendInput(t, tapes.get(t.address) ?? null, nowSec);
    return { t, m, s: trendScore(m.input, nowSec) };
  });
  rows.sort((a, b) => compareTrend(
    { trend: a.s, vol: a.m.input.vol24hUsd, mcap: a.m.input.mcapUsd },
    { trend: b.s, vol: b.m.input.vol24hUsd, mcap: b.m.input.mcapUsd },
  ));
  const trending: TrendingToken[] = rows.slice(0, 20).map(({ t, m, s }, i) => {
    const unread = ["liquidity", "holders"];
    if (m.vol24Base === null) unread.push("volume24h", "vol1h", "traders24h", "txns24h");
    if (m.quoteUsd <= 0) unread.push("quoteUsd");
    return {
      rank: i + 1, address: t.address, name: t.name, symbol: t.symbol, logo: t.logo, sector: t.sector,
      mode: t.mode as TrendingToken["mode"], graduated: t.graduated, kyc: t.kyc, devHoldsBps: t.devHoldsBps,
      priceUsd: t.priceUsd, priceBase: t.priceBase, quoteSymbol: t.quoteSymbol, mcapUsd: t.mcapUsd, progressBps: t.progressBps,
      vol1hUsd: m.input.vol1hUsd ?? 0, volume24hUsd: m.input.vol24hUsd ?? 0, liquidityUsd: 0,
      mcapBase: t.mcapBase, vol1hBase: m.vol1hBase ?? 0, volume24hBase: m.vol24Base ?? 0, liquidityBase: 0,
      quoteUsd: m.quoteUsd, unread,
      txns24h: m.txns ?? 0, traders24h: m.input.traders24h ?? 0, priceChange24hPct: sparkChangePct(t.spark), holders: 0,
      enriched: m.vol24Base !== null,
      score: s.score, parts: s.parts, penalties: s.penalties, turnover: s.turnover,
      why: s.why || (t.graduated ? "graduated" : `${(t.progressBps / 100).toFixed(1)}% to graduation`),
    };
  });
  return {
    chain, at: Date.now(), trending, featured: trending.filter((x) => x.score !== null).slice(0, 3), featuredSource: "score",
    scanned: list.length, enriched: rows.filter((r) => r.m.vol24Base !== null).length,
  };
}
