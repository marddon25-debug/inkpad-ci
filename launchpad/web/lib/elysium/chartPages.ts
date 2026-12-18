// Elysium token chart, pure helpers (no "@/" imports: the node tests load this file directly). 2026-11-11, owner:
// "charts in timeframes are not working perfectly". elyspad-api serves each timeframe as pages of continuous buckets
// (/api/candles/<token>?tf=&limit=&before=); the panel reads a page once, then only the newest buckets.

type Bar = { time: number };
export type Tf = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";

const STEPS: [Tf, number][] = [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600], ["4h", 14400], ["1d", 86400]];
/** The chart opens on its newest ~120 buckets (components/PriceChart.tsx). */
const VIEW_BARS = 120;

/** The timeframe a token's chart opens on: the smallest whose opening view reaches back to its 30th newest trade (all
 *  of its trades when it has fewer, back to its creation). At least 5m, unless the whole token is under 2 hours old.
 *  Measured: BOXA (14k trades a day) 5m; a token launched minutes ago 1m; token A (2 trades, 8 days ago) 4h, where 5m
 *  opened on a flat line with its trades 2,000 buckets back. `times`: trade times (unix s), any order. */
export function initialChartTf(times: readonly number[], created: number | null | undefined, now: number): Tf {
  const ts = times.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => b - a);
  let from = ts.length >= 30 ? ts[29] : ts.length ? ts[ts.length - 1] : now;
  if (ts.length < 30 && created && created > 0) from = Math.min(from, created);
  const span = Math.max(0, now - from);
  const young = !!created && created > 0 && now - created < 2 * 3600;
  for (const [k, s] of STEPS) {
    if (k === "1m" && !young) continue;
    if (s * VIEW_BARS >= span * 1.1) return k;
  }
  return "1d";
}

/** A refreshed tail (the newest buckets) over a loaded page: the page's buckets before the tail's first, then the tail. */
export function spliceTail<C extends Bar>(page: readonly C[], tail: readonly C[]): C[] {
  if (!tail.length) return page as C[];
  if (!page.length) return tail as C[];
  const t0 = tail[0].time;
  let i = page.length;
  while (i > 0 && page[i - 1].time >= t0) i--;
  return [...page.slice(0, i), ...tail];
}

/** Seconds per chart timeframe (elyspad-api /api/candles takes 60 to 86400). */
export const CHART_TF_SEC: Record<Tf, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
/** Buckets per page: the newest 1,500 (1m ~25 h, 5m ~5 days, 15m and up all of Elysium's history). */
export const CANDLE_PAGE = 1500;
/** Buckets a SERVER seeds into the page's HTML (`initialCandles`): the chart opens on its newest ~120, and scrolling back
 *  pages older ones in (`more`); 1,500 were 181 KB of BOXA's 340 KB HTML. */
export const SEED_PAGE = 300;
/** The market proxy path of a token's candle page (after /api/elysium/market/): what the panel fetches, and what a
 *  server that seeds the panel's opening timeframe (`initialCandles`) must fetch to match it. */
export function candlesPath(address: string, tf: Tf, o: { limit?: number; before?: number } = {}): string {
  const q = `tf=${CHART_TF_SEC[tf]}&limit=${o.limit ?? CANDLE_PAGE}${o.before ? `&before=${o.before}` : ""}`;
  return `candles/${address.toLowerCase()}?${q}`;
}
