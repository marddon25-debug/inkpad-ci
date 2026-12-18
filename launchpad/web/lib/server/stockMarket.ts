import "server-only";
// Real-market quotes WITH the day's move, and price history for the /stocks/arc chart. CNBC's keyless services
// (measured 2026-10-31: quote = last/change/change_pct/extended-hours, charts = 1D/5D/1M/1Y/5Y bars), the same
// source lib/server/stockQuotes.ts prices from. Quotes cached 15 s, charts 60 s (1D) to 10 min.

/** divYield: trailing dividend yield as a fraction (CNBC `dividendyield`; 0 when it lists no dividend at all). */
export interface StockQuote { last: number; change: number; changePct: number; prevClose: number | null; ext: number | null; divYield: number | null }
export type ChartRange = "1D" | "5D" | "1M" | "1Y";
export const CHART_RANGES: ChartRange[] = ["1D", "5D", "1M", "1Y"];

const QUOTE_URL = (syms: string[]) =>
  `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${syms.map(encodeURIComponent).join("|")}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
const num = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[,%+]/g, ""));
  return Number.isFinite(n) ? n : null;
};

let quotes: { at: number; m: Map<string, StockQuote> } | null = null;
let inflight: Promise<Map<string, StockQuote>> | null = null;

// Stale-while-revalidate: a quote up to 5 min old answers at once while a fresh one loads behind it, so the
// page never waits on CNBC after the first visit. Only a cold cache, or a ticker never seen, waits.
const QUOTE_FRESH_MS = 15_000;
const QUOTE_STALE_MS = 5 * 60_000;
/** Day quote per ticker (missing = unknown). */
export async function stockQuotes(tickers: string[]): Promise<Map<string, StockQuote>> {
  const want = [...new Set(tickers.map((t) => t.toUpperCase()))].slice(0, 60);
  const age = quotes ? Date.now() - quotes.at : Infinity;
  const covered = !!quotes && want.every((t) => quotes!.m.has(t));
  if (covered && age < QUOTE_FRESH_MS) return quotes!.m;
  if (covered && age < QUOTE_STALE_MS) {
    if (!inflight) void refreshQuotes(want).catch(() => {});
    return quotes!.m;
  }
  // A refresh already running may be for other tickers: wait for it, then fetch only what is still missing.
  if (inflight) { await inflight.catch(() => null); if (quotes && want.every((t) => quotes!.m.has(t))) return quotes.m; }
  return refreshQuotes(want);
}

function refreshQuotes(want: string[]): Promise<Map<string, StockQuote>> {
  if (inflight) return inflight;
  inflight = (async () => {
    const m = new Map<string, StockQuote>(quotes?.m ?? []);
    await Promise.all(
      Array.from({ length: Math.ceil(want.length / 9) }, (_, i) => want.slice(i * 9, i * 9 + 9)).map(async (ch) => {
        const r = await fetch(QUOTE_URL(ch), { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) }).catch(() => null);
        const j = (r?.ok ? await r.json().catch(() => null) : null) as { FormattedQuoteResult?: { FormattedQuote?: Record<string, unknown>[] } } | null;
        for (const q of j?.FormattedQuoteResult?.FormattedQuote ?? []) {
          const last = num(q.last);
          if (!q.symbol || !last || last <= 0) continue;
          const ext = num((q.ExtendedMktQuote as Record<string, unknown> | undefined)?.last);
          const dy = num(q.dividendyield);
          const divYield = dy != null && dy >= 0 ? dy / 100 : q.dividend == null && q.dividendyield == null ? 0 : null;
          m.set(String(q.symbol).toUpperCase(), { last, change: num(q.change) ?? 0, changePct: num(q.change_pct) ?? 0, prevClose: num(q.previous_day_closing), ext: ext && ext > 0 ? ext : null, divYield });
        }
      }),
    );
    quotes = { at: Date.now(), m };
    return m;
  })().finally(() => { inflight = null; });
  return inflight;
}

interface ChartEntry { at: number; v: Promise<{ t: number; c: number }[]>; done?: boolean; refreshing?: boolean }
const charts = new Map<string, ChartEntry>();
const CHART_TTL: Record<ChartRange, number> = { "1D": 60_000, "5D": 300_000, "1M": 600_000, "1Y": 600_000 };

/** Close prices over `range`, oldest first (at most ~240 points). */
export function stockChart(ticker: string, range: ChartRange): Promise<{ t: number; c: number }[]> {
  const k = `${ticker.toUpperCase()}:${range}`;
  const hit = charts.get(k);
  if (hit && Date.now() - hit.at < CHART_TTL[range]) return hit.v;
  // Past its TTL a chart still answers at once (up to 30 min) while the new one loads.
  if (hit?.done && Date.now() - hit.at < 30 * 60_000) { if (!hit.refreshing) { hit.refreshing = true; loadChart(k, ticker, range, hit); } return hit.v; }
  return loadChart(k, ticker, range);
}

async function fetchBars(ticker: string, range: ChartRange): Promise<{ t: number; c: number }[]> {
  const r = await fetch(`https://ts-api.cnbc.com/harmony/app/charts/${range}.json?symbol=${encodeURIComponent(ticker.toUpperCase())}`, {
    cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000),
  });
  const j = (await r.json()) as { barData?: { priceBars?: { close?: string; tradeTimeinMills?: number | string }[] } };
  return (j.barData?.priceBars ?? []).map((b) => ({ t: Number(b.tradeTimeinMills), c: Number(b.close) })).filter((b) => b.t > 0 && b.c > 0);
}

/** The most recent trading session in a 5D series: runs split at gaps over 6 h, the last with 20+ bars (stray weekend
 *  prints are skipped), else the last run. */
export function lastSession(bars: { t: number; c: number }[]): { t: number; c: number }[] {
  const runs: { t: number; c: number }[][] = [];
  for (const b of bars) {
    const run = runs.at(-1);
    if (run && b.t - run[run.length - 1].t <= 6 * 3_600_000) run.push(b); else runs.push([b]);
  }
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i].length >= 20) return runs[i];
  return runs.at(-1) ?? [];
}

function loadChart(k: string, ticker: string, range: ChartRange, prev?: ChartEntry): Promise<{ t: number; c: number }[]> {
  const v = (async () => {
    let bars = await fetchBars(ticker, range);
    // CNBC's 1D is EMPTY (or a few stray prints) before the open and on weekends/holidays: show the last real session
    // (from 5D) instead of no chart.
    if (range === "1D" && bars.length < 20) {
      const session = lastSession(await fetchBars(ticker, "5D").catch(() => []));
      if (session.length > bars.length) bars = session;
    }
    const step = Math.max(1, Math.ceil(bars.length / 240));
    return bars.filter((_, i) => i % step === 0 || i === bars.length - 1);
  })();
  if (prev) {
    // Swap in only a good answer; a failed refresh keeps the old chart.
    v.then((bars) => { if (bars.length) charts.set(k, { at: Date.now(), v: Promise.resolve(bars), done: true }); else prev.refreshing = false; }, () => { prev.refreshing = false; });
    return prev.v;
  }
  const e: ChartEntry = { at: Date.now(), v };
  // An empty answer is never kept: the next request asks again.
  v.then((bars) => { if (bars.length) e.done = true; else if (charts.get(k) === e) charts.delete(k); }, () => { if (charts.get(k) === e) charts.delete(k); });
  charts.set(k, e);
  if (charts.size > 500) charts.delete(charts.keys().next().value!);
  return v;
}
