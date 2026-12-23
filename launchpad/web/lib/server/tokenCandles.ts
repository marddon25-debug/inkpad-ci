// Server-side candles for the token chart (/api/token/<a>/candles?tf=). The chart used to fold the token's WHOLE trade
// history in the browser, so every page load downloaded it: 9,059 trades = 2.38 MB raw / 778 KB gz for UNIPAD
// (2026-11-11), again every 15 s. Here the same trades the tape shows are folded once per timeframe on the server; the
// chart merges these candles (history, trades with time < asOf) with the tape's newest trades (time >= asOf), so a trade
// is never counted twice. Prices and volume stay in the tape's raw units (priceBase / baseAmount): the client applies
// the same unit and USD rate to both. Contract agreed with the chart owner (components/PriceChart.tsx).
import type { Trade } from "./read";

export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }

/** The chart's timeframes (components/PriceChart.tsx TFS), in seconds, finest first. */
export const CANDLE_TFS = [
  { k: "1m", s: 60 },
  { k: "5m", s: 300 },
  { k: "15m", s: 900 },
  { k: "1h", s: 3600 },
  { k: "4h", s: 14400 },
  { k: "1d", s: 86400 },
] as const;
export type CandleTf = (typeof CANDLE_TFS)[number]["k"];

/** Candles of `tf` seconds over the trades with time < asOf: tf-aligned, ascending, unique; empty buckets left out
 *  (the chart draws them flat). `trades` ascending, as the trade store answers. */
export function foldCandles(trades: readonly Trade[], tf: number, asOf: number): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (const t of trades) {
    if (!(t.time < asOf) || !(t.priceBase > 0)) continue;
    const b = Math.floor(t.time / tf) * tf;
    if (!cur || cur.time !== b) {
      if (cur && b < cur.time) continue; // out of order: the store answers ascending, never moves a bar back
      cur = { time: b, open: t.priceBase, high: t.priceBase, low: t.priceBase, close: t.priceBase, volume: 0 };
      out.push(cur);
    }
    if (t.priceBase > cur.high) cur.high = t.priceBase;
    if (t.priceBase < cur.low) cur.low = t.priceBase;
    cur.close = t.priceBase;
    cur.volume += Number.isFinite(t.baseAmount) ? t.baseAmount : 0;
  }
  return out;
}

/** The chart's automatic timeframe for these trades, the same rule as PriceChart's: among the timeframes the history
 *  fills (>= 3 bars over a span of >= 2 buckets), the finest whose continuous series spans it in <= ~200 bars;
 *  "tick" when none does. */
export function autoCandleTf(trades: readonly Trade[]): CandleTf | "tick" {
  const ts = trades.filter((t) => t.priceBase > 0).map((t) => t.time);
  const span = ts.length > 1 ? ts[ts.length - 1] - ts[0] : 0;
  let auto: CandleTf | "tick" = "tick";
  for (const t of CANDLE_TFS) {
    let n = 0;
    let last = NaN;
    for (const x of ts) { const b = Math.floor(x / t.s) * t.s; if (b !== last) { n++; last = b; } }
    if (!(n >= 3 && span >= t.s * 2)) continue;
    auto = t.k;
    if (span / t.s + 1 <= 200) break;
  }
  return auto;
}

/** One page of candles: the newest `limit` buckets before `before` (unix s, exclusive), and whether older ones exist. */
export function candlePage(all: readonly Candle[], limit: number, before: number | null): { candles: Candle[]; more: boolean } {
  const upto = before === null ? all.length : lowerBound(all, before);
  const from = Math.max(0, upto - limit);
  return { candles: all.slice(from, upto), more: from > 0 };
}

function lowerBound(a: readonly Candle[], time: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid].time < time) lo = mid + 1; else hi = mid; }
  return lo;
}

const TAPE_WINDOW_S = 86_400;
const TAPE_MIN_ROWS = 200;
/** The token page's tape (/trades?limit=): every trade of the last 24 h (the Biggest 24h/6h panel), never fewer than the
 *  newest 200 whatever their age (the tape lists 200 rows; UNIPAD had 9,059 trades and none in 24 h on 2026-11-11, so a
 *  pure 24 h cut was an empty "No trades yet"), at most `limit`. Oldest first, like the full answer. `before`: with the one
 *  trade before those 24 h, whose price is what the day's change is measured against. */
export function tapeWindow<T extends { time: number }>(trades: T[], limit: number, nowSec: number, before = false): T[] {
  const asc = trades.every((t, i, a) => i === 0 || a[i - 1].time <= t.time) ? trades : [...trades].sort((a, b) => a.time - b.time);
  const first = asc.findIndex((t) => t.time >= nowSec - TAPE_WINDOW_S);
  const inWindow = first < 0 ? 0 : asc.length - first;
  const n = Math.min(limit, Math.max(inWindow + (before ? 1 : 0), TAPE_MIN_ROWS));
  return asc.slice(Math.max(0, asc.length - n));
}
