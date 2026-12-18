// The trending bar's logic, pure (no I/O, no aliases) so `scripts/trend-bar.test.mjs` imports it.
//
// The bar ranks every chain's tokens together off the shared Discover answer (one server read,
// shared by every visitor). On top of lib/trendScore.ts's LEVEL it adds MOMENTUM: how much the
// score and the price moved over the chosen window, from a server-side history of samples. A
// coin that is climbing fast surfaces before its level catches up, and is tagged "rising".
//
//   window   ranked by                                         price change shown
//   5m       score + 2.0 × score gain over 5 min  (+ price)    5 min
//   1h       score + 1.0 × score gain over 1 h    (+ price)    1 h
//   24h      score (level)                                     24 h
//
//   The momentum bonus is clamped to [-15, +30] points, and a price move adds at most 10 (a
//   price is the cheapest number to push). Momentum that was not measurable (no sample old
//   enough) is unknown: no bonus, no "rising", never a fake 0% change.
//
//   rising   score up ≥ 5 points over the window, or price up ≥ 15% with a score of at least 10
//            (a dead coin's 15% blip is not momentum).

export type BarWindow = "5m" | "1h" | "24h";
export const WINDOW_SEC: Record<BarWindow, number> = { "5m": 300, "1h": 3600, "24h": 86_400 };
const MOMENTUM_WEIGHT: Record<BarWindow, number> = { "5m": 2, "1h": 1, "24h": 0 };

/** One history sample: unix seconds, trend score (null = unscored), USD price (0 = unread). */
export interface Sample { t: number; s: number | null; p: number }

const fin = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The newest sample at or before `at`, or null. Samples may be in any order. */
function sampleAt(h: readonly Sample[], at: number): Sample | null {
  let best: Sample | null = null;
  for (const x of h) if (x.t <= at && (!best || x.t > best.t)) best = x;
  return best;
}

/**
 * Score gain and price change over a window. A sample counts as "the start of the window" only
 * if it is at least 80% of the window old (a 5-minute-old sample is not a 1-hour baseline).
 */
export function momentumOf(h: readonly Sample[], now: number, win: BarWindow, cur: { s: number | null; p: number }): { scoreGain: number | null; pricePct: number | null } {
  const span = WINDOW_SEC[win];
  const base = sampleAt(h, now - span * 0.8);
  if (!base || now - base.t > span * 1.6) return { scoreGain: null, pricePct: null };
  const scoreGain = fin(cur.s) && fin(base.s) ? Math.round((cur.s - base.s) * 10) / 10 : null;
  const pricePct = cur.p > 0 && base.p > 0 ? ((cur.p - base.p) / base.p) * 100 : null;
  return { scoreGain, pricePct };
}

export function isRising(score: number | null, m: { scoreGain: number | null; pricePct: number | null }): boolean {
  if (fin(m.scoreGain) && m.scoreGain >= 5) return true;
  return fin(m.pricePct) && m.pricePct >= 15 && fin(score) && score >= 10;
}

/** Rank key for a window: level plus a clamped momentum bonus. Unscored = -Infinity (last). */
export function rankKey(score: number | null, m: { scoreGain: number | null; pricePct: number | null }, win: BarWindow): number {
  if (!fin(score)) return -Infinity;
  const w = MOMENTUM_WEIGHT[win];
  if (!w) return score;
  const gain = fin(m.scoreGain) ? Math.max(-15, Math.min(30, m.scoreGain * w)) : 0;
  const px = fin(m.pricePct) ? Math.max(-5, Math.min(10, m.pricePct / 5)) : 0;
  return score + gain + px;
}

/** Ticker key for copycat detection: case, a leading "$" and surrounding space do not count. */
export const tickerKey = (symbol: string) => symbol.trim().replace(/^\$+/, "").toUpperCase();

/**
 * One token per ticker. Copycats (the same ticker on other contracts, on any chain) collapse into
 * the best-ranked one; ties go to the OLDER launch, which is the original. Unnamed tickers are
 * never merged. Returns the survivors in input order, each with how many copies it absorbed.
 */
export function dedupeByTicker<T extends { symbol: string; createdAt: number; key: number }>(items: readonly T[]): (T & { copies: number })[] {
  const best = new Map<string, { it: T; copies: number }>();
  const older = (a: T, b: T) => (a.createdAt || Infinity) < (b.createdAt || Infinity);
  for (const it of items) {
    const k = tickerKey(it.symbol);
    if (!k) continue;
    const cur = best.get(k);
    if (!cur) { best.set(k, { it, copies: 0 }); continue; }
    const win = it.key > cur.it.key || (it.key === cur.it.key && older(it, cur.it)) ? it : cur.it;
    best.set(k, { it: win, copies: cur.copies + 1 });
  }
  const copies = new Map([...best.values()].map((v) => [v.it, v.copies]));
  // input (rank) order; unnamed tickers are never merged
  return items.filter((it) => !tickerKey(it.symbol) || copies.has(it)).map((it) => ({ ...it, copies: copies.get(it) ?? 0 }));
}

/** What the bar knows about a token's safety, all from data the feed already carries. */
export interface SafetyInput {
  blocklisted: boolean;
  /** Steady-state tax (not the decaying anti-snipe premium), bps. */
  taxBps: number;
  /** Dev wallets' sells as % of supply, null = not read. */
  devSoldPct: number | null;
  /** Pool liquidity in USD, null = not read. */
  liquidityUsd: number | null;
  mcapUsd: number;
  /** Trades on a bonding curve (no LP to pull). */
  onCurve: boolean;
}

/** A reason to keep a token off the bar (honeypot or rug signs), or null. Unknowns never exclude. */
export function excludeReason(x: SafetyInput): string | null {
  if (x.blocklisted) return "blocklisted";
  if (x.taxBps > 2_500) return "honeypot-level tax";
  if (fin(x.devSoldPct) && x.devSoldPct >= 50) return "dev dumped";
  if (!x.onCurve && fin(x.liquidityUsd) && x.liquidityUsd < 5 && x.mcapUsd > 500) return "liquidity pulled";
  return null;
}

/** History hygiene: one sample per minute, full resolution for 2 h, one per 30 min to 25 h. */
export function pruneHistory(h: readonly Sample[], now: number): Sample[] {
  const sorted = [...h].filter((x) => x.t > now - 25 * 3600).sort((a, b) => a.t - b.t);
  const out: Sample[] = [];
  let lastBucket = -1;
  for (const x of sorted) {
    const recent = x.t > now - 2 * 3600;
    const bucket = recent ? Math.floor(x.t / 60) : Math.floor(x.t / 1800);
    const key = recent ? bucket * 2 + 1 : bucket * 2; // keep the two resolutions' buckets apart
    if (key === lastBucket) { out[out.length - 1] = x; continue; }
    out.push(x);
    lastBucket = key;
  }
  return out;
}
