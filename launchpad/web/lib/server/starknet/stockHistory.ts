import "server-only";
import { stockRouteBConfig } from "./stockRouteB";
import { decodeYahoo } from "../../stockHistoryDecode";

// The stocks page chart (owner 2026-12-14: "learn from astock.fi"): the underlying share's price history, from Yahoo's
// keyless chart endpoint (query1, then query2). Only the route's own tickers are read, so a caller can't make this
// fetch anything else; answers are cached per ticker and range, and a failure is never cached or drawn as a line.

// owner 2026-12-15 ("fix charts to show live prices"): today is drawn in 1-minute bars and re-read every 15 s
// (it was 5-minute bars kept for 60 s, so the line ended minutes behind the price in the list).
export const HISTORY_RANGES = { "1D": ["1d", "1m"], "1M": ["1mo", "60m"], "3M": ["3mo", "1d"], "1Y": ["1y", "1d"] } as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;
export const HISTORY_TTL_MS: Record<HistoryRange, number> = { "1D": 15_000, "1M": 10 * 60_000, "3M": 30 * 60_000, "1Y": 60 * 60_000 };
export interface StockHistory { ticker: string; range: HistoryRange; t: number[]; c: number[]; prevClose: number | null; price: number | null }

export const isRange = (r: string): r is HistoryRange => Object.prototype.hasOwnProperty.call(HISTORY_RANGES, r);

const cache = new Map<string, { at: number; p: Promise<StockHistory> }>();
export function stockHistory(ticker: string, range: string, now = Date.now()): Promise<StockHistory> {
  const T = ticker.toUpperCase();
  if (!isRange(range)) return Promise.reject(Object.assign(new Error("range is 1D, 1M, 3M or 1Y"), { status: 400 }));
  if (!stockRouteBConfig()?.stocks[T]) return Promise.reject(Object.assign(new Error("not a STARKPad stock"), { status: 404 }));
  const key = `${T}:${range}`, hit = cache.get(key);
  if (hit && now - hit.at < HISTORY_TTL_MS[range]) return hit.p;
  const p = read(T, range);
  cache.set(key, { at: now, p });
  p.catch(() => { if (cache.get(key)?.p === p) cache.delete(key); });
  return p;
}

async function read(T: string, range: HistoryRange): Promise<StockHistory> {
  const [r, i] = HISTORY_RANGES[range];
  for (const host of ["query1", "query2"]) {
    const j = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(T)}?range=${r}&interval=${i}&includePrePost=false`, {
      headers: { "user-agent": "Mozilla/5.0" }, cache: "no-store", signal: AbortSignal.timeout(6_000),
    }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const d = decodeYahoo(j);
    if (d) return { ticker: T, range, ...d };
  }
  throw Object.assign(new Error("price history is unavailable right now"), { status: 503 });
}
