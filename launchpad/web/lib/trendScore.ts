// THE trending score: one pure function for every list that says "Trending" (the strip under
// the nav, the rail, Discover's Trending sort), on every chain. No I/O and no path aliases, so
// `scripts/trend-score.test.mjs` imports it directly.
//
//   score = 100 × base × gates
//
//   base  = Σ wᵢ·normᵢ over the KNOWN terms, renormalised by the known weight, then scaled by
//           confidence (0.6 + 0.4 × coverage) so a token we could barely read never outranks
//           one we measured. Under 40% coverage the score is null: "unknown", ranked last.
//           A term whose input is null was NOT READ - it is dropped, never scored as 0.
//
//   term       weight  measures
//   vol24h      0.20   24h USD volume                      ln(1+v)/ln(1+$1M)
//   vol1h       0.12   last-hour USD volume (right now)    ln(1+v)/ln(1+$50k)
//   turnover    0.14   24h volume ÷ market cap             full credit at 0.5× a day
//   mcap        0.10   market cap AGAINST ITS LAUNCH CAP: growth since launch, ln(1+(x−1))/ln(1+19)
//                      (20× launch = full credit; at or under its launch cap = 0). Only when the
//                      launch cap is unknown does the absolute cap stand in, ln(1+m)/ln(1+$10M).
//   liquidity   0.06   pool depth                          ln(1+l)/ln(1+$500k)
//   holders     0.10   holder count                        ln(1+h)/ln(1+2,000)
//   growth      0.08   wallets buying for the first time in 6h (holder growth), ref 50
//   traders     0.10   DISTINCT wallets trading in 24h     ln(1+n)/ln(1+300)
//   txns        0.04   24h trades                          ln(1+n)/ln(1+1,000)
//   recency     0.06   time since the last trade           exp(−age / 6h)
//
//   gates (multiplicative, each named in `penalties` so the tooltip can say why):
//   bigCap      the bigger the cap, the more volume it must show. Weight 0 at $100k, 1 at $10M;
//               at full weight a coin trading under 5% of its cap a day keeps only 40% of its
//               score. A big cap cannot ride its size; it needs real turnover.
//   thin        fewer than 5 distinct traders: 0.35 + 0.13 per trader. A small cap cannot top
//               the list on a handful of trades.
//   oneWallet   one wallet is over 40% of the 24h volume: down to 0.35.
//   cycling     over 50% of the volume comes from wallets that both bought AND sold in the
//               window (the same wallets round-tripping): down to 0.4.
//   depth       24h volume over 25× liquidity is not organic churn: down to 0.4.
//   dev / bag   the creator holds ≥ 5% (up to ×0.5), or one wallet holds ≥ 20% of supply (×0.7).

import { fmtUsdCompact } from "./format";

export type TrendTerm = "vol24h" | "vol1h" | "turnover" | "mcap" | "liquidity" | "holders" | "growth" | "traders" | "txns" | "recency";
export type TrendGate = "bigCap" | "thin" | "oneWallet" | "cycling" | "depth" | "dev" | "bag";

export const TREND_WEIGHT: Record<TrendTerm, number> = {
  vol24h: 0.2, vol1h: 0.12, turnover: 0.14, mcap: 0.1, liquidity: 0.06,
  holders: 0.1, growth: 0.08, traders: 0.1, txns: 0.04, recency: 0.06,
};
// References sit high on purpose: a reference is where a term saturates, and a low one made
// $150K and $3M of volume score the same - so size could not win even with real volume.
const REF = { vol24h: 1_000_000, vol1h: 50_000, mcap: 10_000_000, liquidity: 500_000, holders: 2_000, growth: 50, traders: 300, txns: 1_000, turnover: 0.5, launchMultiple: 20, recencySec: 6 * 3600 } as const;
const LABEL: Record<TrendTerm, string> = {
  vol24h: "24h volume", vol1h: "1h volume", turnover: "Turnover", mcap: "Market cap", liquidity: "Liquidity",
  holders: "Holders", growth: "New buyers 6h", traders: "Traders 24h", txns: "24h trades", recency: "Last trade",
};

/** Every field: null = not read (unknown). 0 = measured zero. */
export interface TrendInput {
  vol24hUsd: number | null;
  vol1hUsd: number | null;
  mcapUsd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  newBuyers6h: number | null;
  txns24h: number | null;
  /** Distinct wallets that traded (bought or sold) in 24h; falls back to distinct buyers. */
  traders24h: number | null;
  /** The largest single wallet's share of 24h volume, 0..1. */
  topTraderShare: number | null;
  /** Share of 24h volume from wallets that both bought and sold in the window, 0..1. */
  roundTripShare: number | null;
  /** Unix seconds of the newest trade, 0 = never traded. */
  lastTradeAt: number | null;
  /** Market cap at launch (first fill), USD. Optional: older callers and partial tapes omit it. */
  launchMcapUsd?: number | null;
  devHoldsBps: number | null;
  topHolderPct: number | null;
}

export interface TrendPartOut { key: TrendTerm; label: string; raw: number; norm: number; weight: number; points: number }
export interface TrendPenaltyOut { key: TrendGate; label: string; factor: number; note: string }
export interface TrendScore {
  /** 0..100, or null when too little was read to rank honestly. */
  score: number | null;
  coverage: number;
  parts: TrendPartOut[];
  penalties: TrendPenaltyOut[];
  /** 24h volume ÷ market cap, when both read. */
  turnover: number | null;
  /** Market cap ÷ launch market cap, when both read. */
  sinceLaunch: number | null;
  /** One line for the hover: "$84K vol 24h · 312 holders · 1.9× turnover". */
  why: string;
}

const known = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);
const logNorm = (x: number, ref: number) => clamp01(Math.log1p(Math.max(0, x)) / Math.log1p(ref));
const pct = (x: number) => `${Math.round(x * 100)}%`;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function trendScore(m: TrendInput, nowSec: number): TrendScore {
  const vol24 = known(m.vol24hUsd) ? Math.max(0, m.vol24hUsd) : null;
  const mcap = known(m.mcapUsd) && m.mcapUsd > 0 ? m.mcapUsd : null; // a launched token's cap is never a real 0
  const turnover = vol24 !== null && mcap !== null ? vol24 / mcap : null;
  const traders = known(m.traders24h) ? Math.max(0, m.traders24h) : null;
  const launch = known(m.launchMcapUsd) && m.launchMcapUsd > 0 ? m.launchMcapUsd : null;
  const sinceLaunch = mcap !== null && launch !== null ? mcap / launch : null;

  const raw: Partial<Record<TrendTerm, number>> = {};
  const norm: Partial<Record<TrendTerm, number>> = {};
  const put = (k: TrendTerm, r: number, n: number) => { raw[k] = r; norm[k] = clamp01(n); };
  if (vol24 !== null) put("vol24h", vol24, logNorm(vol24, REF.vol24h));
  if (known(m.vol1hUsd)) put("vol1h", m.vol1hUsd, logNorm(m.vol1hUsd, REF.vol1h));
  if (turnover !== null) put("turnover", turnover, Math.log1p(turnover * 20) / Math.log1p(REF.turnover * 20));
  if (sinceLaunch !== null) put("mcap", sinceLaunch, logNorm(Math.max(0, sinceLaunch - 1), REF.launchMultiple - 1));
  else if (mcap !== null) put("mcap", mcap, logNorm(mcap, REF.mcap));
  if (known(m.liquidityUsd)) put("liquidity", m.liquidityUsd, logNorm(m.liquidityUsd, REF.liquidity));
  if (known(m.holders)) put("holders", m.holders, logNorm(m.holders, REF.holders));
  if (known(m.newBuyers6h)) put("growth", m.newBuyers6h, logNorm(m.newBuyers6h, REF.growth));
  if (traders !== null) put("traders", traders, logNorm(traders, REF.traders));
  if (known(m.txns24h)) put("txns", m.txns24h, logNorm(m.txns24h, REF.txns));
  if (known(m.lastTradeAt)) put("recency", m.lastTradeAt > 0 ? Math.max(0, nowSec - m.lastTradeAt) : -1, m.lastTradeAt > 0 ? Math.exp(-Math.max(0, nowSec - m.lastTradeAt) / REF.recencySec) : 0);

  const keys = (Object.keys(TREND_WEIGHT) as TrendTerm[]).filter((k) => norm[k] !== undefined);
  const coverage = r3(keys.reduce((s, k) => s + TREND_WEIGHT[k], 0));
  const parts: TrendPartOut[] = keys.map((k) => ({
    key: k, label: k === "mcap" && sinceLaunch !== null ? "Since launch" : LABEL[k], raw: raw[k]!, norm: r3(norm[k]!), weight: TREND_WEIGHT[k],
    points: Math.round(TREND_WEIGHT[k] * norm[k]! * 1000) / 10,
  }));

  const penalties: TrendPenaltyOut[] = [];
  const gate = (key: TrendGate, label: string, factor: number, note: string) => {
    if (factor < 0.999) penalties.push({ key, label, factor: r3(Math.max(0, factor)), note });
  };

  // Big cap: volume must carry it.
  if (mcap !== null) {
    const capW = clamp01(Math.log10(mcap / 100_000) / 2);
    if (capW > 0) {
      if (turnover !== null) {
        gate("bigCap", "Big cap, thin volume", 1 - capW * 0.6 * (1 - clamp01(turnover / 0.05)),
          `${pct(turnover)} of the market cap traded in 24h; a cap this size needs about 5%.`);
      } else {
        gate("bigCap", "Big cap, volume not read", 1 - capW * 0.3, "The cap is large and its volume could not be read.");
      }
    }
  }
  if (traders !== null && traders < 5) gate("thin", "Few traders", 0.35 + 0.13 * traders, `Only ${traders} wallet${traders === 1 ? "" : "s"} traded in 24h.`);
  if (known(m.topTraderShare) && m.topTraderShare > 0.4) gate("oneWallet", "One wallet dominates", Math.max(0.35, 1 - (m.topTraderShare - 0.4) * 1.1), `One wallet is ${pct(m.topTraderShare)} of the 24h volume.`);
  if (known(m.roundTripShare) && m.roundTripShare > 0.5) gate("cycling", "Same wallets cycling", Math.max(0.4, 1 - (m.roundTripShare - 0.5) * 1.2), `${pct(m.roundTripShare)} of the volume is wallets that both bought and sold.`);
  if (vol24 !== null && vol24 > 0 && known(m.liquidityUsd) && m.liquidityUsd > 0 && vol24 / m.liquidityUsd > 25) {
    const x = vol24 / m.liquidityUsd;
    gate("depth", "Volume far above depth", Math.max(0.4, 25 / x), `24h volume is ${Math.round(x)}× the pool's liquidity.`);
  }
  if (known(m.devHoldsBps) && m.devHoldsBps >= 500) gate("dev", "Creator holds supply", 1 - Math.min(0.5, m.devHoldsBps / 10_000), `The creator holds ${(m.devHoldsBps / 100).toFixed(1)}% of supply.`);
  if (known(m.topHolderPct) && m.topHolderPct >= 20) gate("bag", "One big holder", 0.7, `One wallet holds ${m.topHolderPct.toFixed(1)}% of supply.`);

  const why = [
    vol24 !== null ? `${fmtUsdCompact(vol24)} vol 24h` : null,
    known(m.holders) ? `${Math.round(m.holders).toLocaleString("en-US")} holder${Math.round(m.holders) === 1 ? "" : "s"}` : null,
    sinceLaunch !== null ? `${sinceLaunch >= 10 ? Math.round(sinceLaunch) : sinceLaunch.toFixed(1)}× since launch` : null,
    turnover !== null ? `${turnover >= 10 ? Math.round(turnover) : turnover >= 0.1 ? turnover.toFixed(1) : turnover > 0 ? "<0.1" : "0"}× turnover` : null,
    traders !== null ? `${traders} trader${traders === 1 ? "" : "s"}` : null,
  ].filter(Boolean).join(" · ");

  if (coverage < 0.4) return { score: null, coverage, parts, penalties, turnover, sinceLaunch, why };
  const base = keys.reduce((s, k) => s + TREND_WEIGHT[k] * norm[k]!, 0) / coverage;
  const confidence = 0.6 + 0.4 * coverage;
  const factor = penalties.reduce((f, p) => f * p.factor, 1);
  return { score: Math.round(base * confidence * factor * 1000) / 10, coverage, parts, penalties, turnover, sinceLaunch, why };
}

/** The inputs off a Discover stats record (lib/tokenStats.ts TokenStats), structurally typed so
 *  this module needs nothing from it. The tape-level wallet mix is not in that record, so the
 *  one-wallet and cycling gates stay unknown (skipped) there; every other term is the same. */
export function trendInputOf(s: {
  volume24hUsd: number | null; vol1hUsd: number | null; liquidityUsd: number | null; holders: number | null;
  newBuyers6h: number | null; buys24h: number | null; sells24h: number | null; buyers24h: number | null;
  lastTradeAt: number | null; devHoldsBps: number | null; topHolderPct: number | null; launchMcapUsd?: number | null;
}, mcapUsd: number | null | undefined): TrendInput {
  const txns = s.buys24h !== null && s.sells24h !== null ? s.buys24h + s.sells24h : null;
  return {
    vol24hUsd: s.volume24hUsd, vol1hUsd: s.vol1hUsd, mcapUsd: known(mcapUsd) && mcapUsd > 0 ? mcapUsd : null,
    liquidityUsd: s.liquidityUsd, holders: s.holders, newBuyers6h: s.newBuyers6h, txns24h: txns,
    // distinct buyers is the closest the record has to distinct traders; no trades = 0 traders
    traders24h: s.buyers24h !== null ? (txns === 0 ? 0 : s.buyers24h) : null,
    topTraderShare: null, roundTripShare: null,
    lastTradeAt: s.lastTradeAt, devHoldsBps: s.devHoldsBps, topHolderPct: s.topHolderPct,
    launchMcapUsd: s.launchMcapUsd ?? null,
  };
}

/** Rank order: scored first (high to low), unknown last; ties by 24h volume, then cap. */
export function compareTrend(a: { trend: Pick<TrendScore, "score"> | null; vol: number | null; mcap: number | null }, b: typeof a): number {
  const sa = a.trend?.score, sb = b.trend?.score;
  const ka = known(sa), kb = known(sb);
  if (ka && kb && sa !== sb) return (sb as number) - (sa as number);
  if (ka !== kb) return ka ? -1 : 1;
  return (known(b.vol) ? b.vol : -1) - (known(a.vol) ? a.vol : -1) || (known(b.mcap) ? b.mcap : -1) - (known(a.mcap) ? a.mcap : -1);
}

/** Wallet-level evidence off a 24h tape: distinct traders, the biggest wallet's share of the
 *  volume, and the share from wallets that both bought and sold in the window. */
export function walletMix(trades: readonly { time: number; side: "buy" | "sell"; base: number; trader: string }[], nowSec: number): {
  traders24h: number; buyers24h: number; sellers24h: number; topTraderShare: number | null; roundTripShare: number | null; lastTradeAt: number;
} {
  const from = nowSec - 86_400;
  const vol = new Map<string, number>();
  const buy = new Set<string>();
  const sell = new Set<string>();
  let total = 0;
  let lastTradeAt = 0;
  for (const t of trades) {
    const ts = Number(t.time) || 0;
    if (ts > lastTradeAt) lastTradeAt = ts;
    if (ts < from || ts > nowSec + 300) continue;
    const w = String(t.trader).toLowerCase();
    const b = Math.max(0, Number(t.base) || 0);
    total += b;
    if (vol.size < 20_000 || vol.has(w)) vol.set(w, (vol.get(w) ?? 0) + b);
    (t.side === "buy" ? buy : sell).add(w);
  }
  let top = 0;
  let cycled = 0;
  for (const [w, v] of vol) {
    if (v > top) top = v;
    if (buy.has(w) && sell.has(w)) cycled += v;
  }
  return {
    traders24h: vol.size,
    buyers24h: buy.size,
    sellers24h: sell.size,
    topTraderShare: total > 0 ? top / total : null,
    roundTripShare: total > 0 ? cycled / total : null,
    lastTradeAt,
  };
}
