// Real-market US stock/ETF prices (owner's call 2026-10-29: Uni stocks follow the REAL market, not a
// thin Robinhood Chain pool). CNBC's keyless quote service, 9 symbols a request, measured reliable
// from servers (Yahoo refuses most datacentre requests). Per SHARE, USD; 30 s cache.

const URL_ = (syms: string[]) =>
  `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${syms.map(encodeURIComponent).join("|")}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
let cache: { at: number; px: Map<string, number> } | null = null;

/** Last price per share by ticker (missing = unknown, never 0). */
export async function realStockPrices(tickers: string[]): Promise<Map<string, number>> {
  if (cache && Date.now() - cache.at < 30_000 && tickers.every((t) => cache!.px.has(t))) return cache.px;
  const px = new Map<string, number>(cache?.px ?? []);
  const uniq = [...new Set(tickers.map((t) => t.toUpperCase()))];
  await Promise.all(
    Array.from({ length: Math.ceil(uniq.length / 9) }, (_, i) => uniq.slice(i * 9, i * 9 + 9)).map(async (ch) => {
      const r = await fetch(URL_(ch), { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) }).catch(() => null);
      const j = (r?.ok ? await r.json().catch(() => null) : null) as { FormattedQuoteResult?: { FormattedQuote?: { symbol?: string; last?: string }[] } } | null;
      for (const q of j?.FormattedQuoteResult?.FormattedQuote ?? []) {
        const v = Number(String(q.last ?? "").replace(/,/g, ""));
        if (q.symbol && Number.isFinite(v) && v > 0) px.set(q.symbol.toUpperCase(), v);
      }
    }),
  );
  cache = { at: Date.now(), px };
  return px;
}

// ───────────────────────────── stock route B: a price that fails closed (audit 2026-12-11 round 2, M-2) ─────────────
// realStockPrices above keeps the last price it ever read and re-stamps it on every call, so a feed that dies keeps
// answering as fresh. Route B's price gate needs the opposite: a price is used only when THIS feed said it recently, by
// the feed's OWN trade time (CNBC `last_time`, or the extended-hours quote's), and every failure is "unknown".
/** The newest a trade print may be and still count (the feed's own time, not when we fetched it). */
export const STOCK_PRICE_MAX_AGE_MS = 180_000;
/** A print stamped this far in the future (clock skew) is not trusted either. */
export const STOCK_PRICE_SKEW_MS = 60_000;
/** One successful fetch answers every caller for this long (never re-stamped, never kept past a failure). */
const TIMED_TTL_MS = 10_000;
export interface TimedQuote { px: number; at: number }
/** CNBC's time: a full ISO time with an offset ("2026-12-10T21:37:40.010-0500"); a date alone ("2026-12-10", what it
 *  sends after the close) has no time of day and is NOT a time: null. */
export function cnbcTime(v: unknown): number | null {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}:?\d{2}|Z)$/.test(s)) return null;
  const t = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(t) ? t : null;
}
type CnbcQuote = { symbol?: string; last?: string; last_time?: string; ExtendedMktQuote?: { last?: string; last_time?: string } };
/** The newest print of one CNBC quote (regular or extended hours) with a real time, or null. Pure (tested). */
export function cnbcPrint(q: CnbcQuote): TimedQuote | null {
  const one = (last: unknown, time: unknown): TimedQuote | null => {
    const px = Number(String(last ?? "").replace(/,/g, "")), at = cnbcTime(time);
    return Number.isFinite(px) && px > 0 && at !== null ? { px, at } : null;
  };
  const a = one(q.last, q.last_time), b = q.ExtendedMktQuote ? one(q.ExtendedMktQuote.last, q.ExtendedMktQuote.last_time) : null;
  return a && b ? (b.at > a.at ? b : a) : (a ?? b);
}
/** 2026-12-19 live (Saturday): every off-hours quote answered "Checking the market price: retrying." because the feed
 *  sends the closing print's time as a date alone ("2026-12-18") once the session is over, and cnbcTime refuses a date
 *  (audit round 2 M-2, kept as is for the live reference). For the LAST-PRINT path only (the off-hours breaker, max age
 *  LAST_PRINT_MAX_AGE_MS) a date alone is stamped 04:00 UTC of that day: midnight New York in summer, earlier than any
 *  print of that day in either season, so the print can only look older than it is, never fresher. */
export function cnbcLastTime(v: unknown): number | null {
  const t = cnbcTime(v);
  if (t !== null) return t;
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = Date.parse(`${s}T04:00:00Z`);
  return Number.isFinite(d) ? d : null;
}
/** cnbcPrint for the last-print path: the same choice, with cnbcLastTime. Pure (tested). */
export function cnbcLastPrint(q: CnbcQuote): TimedQuote | null {
  const one = (last: unknown, time: unknown): TimedQuote | null => {
    const px = Number(String(last ?? "").replace(/,/g, "")), at = cnbcLastTime(time);
    return Number.isFinite(px) && px > 0 && at !== null ? { px, at } : null;
  };
  const a = one(q.last, q.last_time), b = q.ExtendedMktQuote ? one(q.ExtendedMktQuote.last, q.ExtendedMktQuote.last_time) : null;
  // same day, both dated only: the extended-hours print came after the close
  return a && b ? (b.at >= a.at ? b : a) : (a ?? b);
}
/** Is this print fresh enough to price a trade at `now`? Pure (tested). */
export const printFresh = (q: TimedQuote | null | undefined, now: number) => !!q && q.at <= now + STOCK_PRICE_SKEW_MS && now - q.at <= STOCK_PRICE_MAX_AGE_MS;
const timed = new Map<string, { fetched: number; q: TimedQuote | null }>();
/** Speed audit 2026-12-14: the feed answers in ~0.3 s; a stalled fetch held a ready order 8 s (16 s with the guard's
 *  retry). 3 s, then the retry. */
export const FRESH_QUOTE_TIMEOUT_MS = 3_000;
/** Route B's reference prices: per ticker, the feed's newest print with its own time, only when it is fresh
 *  (printFresh) and came from a fetch in the last TIMED_TTL_MS. Missing = unknown (a failure is never a price). */
export async function freshStockQuotes(tickers: string[], now = Date.now(), fetcher: typeof fetch = fetch): Promise<Map<string, TimedQuote>> {
  const uniq = [...new Set(tickers.map((t) => t.toUpperCase()))];
  const need = uniq.filter((t) => { const h = timed.get(t); return !h || now - h.fetched >= TIMED_TTL_MS || h.fetched > now; });
  await Promise.all(
    Array.from({ length: Math.ceil(need.length / 9) }, (_, i) => need.slice(i * 9, i * 9 + 9)).map(async (ch) => {
      for (const t of ch) timed.delete(t); // a failed fetch leaves nothing behind
      const r = await fetcher(URL_(ch), { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(FRESH_QUOTE_TIMEOUT_MS) }).catch(() => null);
      const j = (r?.ok ? await r.json().catch(() => null) : null) as { FormattedQuoteResult?: { FormattedQuote?: CnbcQuote[] } } | null;
      for (const q of j?.FormattedQuoteResult?.FormattedQuote ?? []) {
        const s = q.symbol?.toUpperCase();
        if (s && ch.includes(s)) timed.set(s, { fetched: now, q: cnbcPrint(q) });
      }
    }),
  );
  const out = new Map<string, TimedQuote>();
  for (const t of uniq) { const h = timed.get(t); if (h && printFresh(h.q, now)) out.set(t, h.q!); }
  return out;
}
/** Tests: forget every timed quote. */
export const resetFreshStockQuotes = () => { timed.clear(); lastPrints.clear(); };

// ───────────────────────────── 24/7 trading (owner 2026-12-15): the last print, for nights and weekends ─────────────
// With STOCK_ROUTE_B_ALWAYS_OPEN=1 an order outside the feed's hours is checked against the LAST print (the close or
// the last extended-hours trade). It still fails closed: the print must carry the feed's own time, be no older than
// LAST_PRINT_MAX_AGE_MS (a long weekend), and come from a fetch that worked in the last LAST_PRINT_TTL_MS.
/** A last print older than this is not a reference (Friday 20:00 to Tuesday 04:00 New York is 80 h). */
export const LAST_PRINT_MAX_AGE_MS = 100 * 3_600_000;
const LAST_PRINT_TTL_MS = 60_000;
const lastPrints = new Map<string, { fetched: number; q: TimedQuote | null }>();
/** Is this print usable as an off-hours reference at `now`? Pure (tested). */
export const lastPrintUsable = (q: TimedQuote | null | undefined, now: number) => !!q && q.at <= now + STOCK_PRICE_SKEW_MS && now - q.at <= LAST_PRINT_MAX_AGE_MS;
/** Per ticker, the feed's newest print with its own time, whatever the hour. Missing = unknown. */
export async function lastStockPrints(tickers: string[], now = Date.now(), fetcher: typeof fetch = fetch): Promise<Map<string, TimedQuote>> {
  const uniq = [...new Set(tickers.map((t) => t.toUpperCase()))];
  const need = uniq.filter((t) => { const h = lastPrints.get(t); return !h || now - h.fetched >= LAST_PRINT_TTL_MS || h.fetched > now; });
  await Promise.all(
    Array.from({ length: Math.ceil(need.length / 9) }, (_, i) => need.slice(i * 9, i * 9 + 9)).map(async (ch) => {
      for (const t of ch) lastPrints.delete(t); // a failed fetch leaves nothing behind
      const r = await fetcher(URL_(ch), { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(FRESH_QUOTE_TIMEOUT_MS) }).catch(() => null);
      const j = (r?.ok ? await r.json().catch(() => null) : null) as { FormattedQuoteResult?: { FormattedQuote?: CnbcQuote[] } } | null;
      for (const q of j?.FormattedQuoteResult?.FormattedQuote ?? []) {
        const s = q.symbol?.toUpperCase();
        if (s && ch.includes(s)) lastPrints.set(s, { fetched: now, q: cnbcLastPrint(q) });
      }
    }),
  );
  const out = new Map<string, TimedQuote>();
  for (const t of uniq) { const h = lastPrints.get(t); if (h && lastPrintUsable(h.q, now)) out.set(t, h.q!); }
  return out;
}
