// STRK/USD for the bundle desk's side chart (owner 2026-12-12: "include starknet chart as well ... smaller side"): Binance's
// public STRKUSDT klines (data-api.binance.vision, the market-data host that answers from any region), parsed here.
// Pure; scripts/strk-klines.test.mjs.

// our timeframe -> Binance's interval (owner 2026-12-12: "1m time frame up to 1d")
export const STRK_TFS = { "1m": "1m", "5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d" } as const;
export type StrkTf = keyof typeof STRK_TFS;
export const STRK_TF_LIST = Object.keys(STRK_TFS) as StrkTf[];
/** one shared read per timeframe per this long, for every viewer (owner 2026-12-12: "needs to be live": the last
 *  candle moves every ~5 s on 1m / 5m, every 15 s otherwise) */
export const STRK_CACHE_MS: Record<StrkTf, number> = { "1m": 5_000, "5m": 5_000, "15m": 15_000, "1h": 15_000, "4h": 15_000, "1d": 15_000 };
/** how often the desk's chart asks (the cache above answers; never a per-user Binance read) */
export const STRK_POLL_MS: Record<StrkTf, number> = STRK_CACHE_MS;
/** TradingView's interval parameter for the same timeframe */
export const STRK_TV_INTERVAL: Record<StrkTf, string> = { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D" };
export const STRK_BARS = 120;
export const STRK_TIMEOUT_MS = 8_000;

export interface StrkBar { time: number; open: number; high: number; low: number; close: number }
export interface StrkChart {
  tf: StrkTf; bars: StrkBar[]; price: number | null; change24hPct: number | null; at: number;
  /** served from the last good read because a refresh failed; ageSec = how old that read is */
  stale?: boolean; ageSec?: number;
}

/** One read of a timeframe: candles (one retry) + the 24 h ticker (optional). `get` fetches a Binance path as JSON. */
export async function readStrkChart(tf: StrkTf, get: (path: string) => Promise<unknown>, now: () => number = Date.now, retries = 1): Promise<StrkChart> {
  let last: unknown = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const [k, t] = await Promise.all([get(`/klines?symbol=STRKUSDT&interval=${STRK_TFS[tf]}&limit=${STRK_BARS}`), get(`/ticker/24hr?symbol=STRKUSDT`).catch(() => null)]);
      const bars = parseKlines(k);
      if (!bars.length) throw new Error("no STRK candles");
      const tk = parseTicker(t);
      return { tf, bars, price: tk.price ?? bars[bars.length - 1].close, change24hPct: tk.change24hPct, at: now() };
    } catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error("STRK chart unavailable");
}

/** The last good read per timeframe, served (marked stale, with its age) when a refresh fails: the card never goes
 *  blank while any earlier data exists. */
export function strkLastGood() {
  const last = new Map<StrkTf, StrkChart>();
  return {
    keep(c: StrkChart): StrkChart { last.set(c.tf, c); return c; },
    fallback(tf: StrkTf, now: number): StrkChart | null {
      const c = last.get(tf);
      return c ? { ...c, stale: true, ageSec: Math.max(0, Math.round((now - c.at) / 1000)) } : null;
    },
  };
}

/** Binance kline rows ([openTimeMs, "o", "h", "l", "c", ...]) as bars, oldest first; malformed rows dropped. */
export function parseKlines(raw: unknown): StrkBar[] {
  if (!Array.isArray(raw)) return [];
  const out: StrkBar[] = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const [t, o, h, l, c] = [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4])];
    if (![t, o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) continue;
    const time = Math.floor(t / 1000);
    if (out.length && time <= out[out.length - 1].time) continue; // (the chart throws on out-of-order times)
    out.push({ time, open: o, high: h, low: l, close: c });
  }
  return out;
}

/** The 24 h ticker's change (%) and last price; null = unread. */
export function parseTicker(raw: unknown): { price: number | null; change24hPct: number | null } {
  const r = raw as { lastPrice?: unknown; priceChangePercent?: unknown } | null;
  const p = Number(r?.lastPrice), c = Number(r?.priceChangePercent);
  return { price: Number.isFinite(p) && p > 0 ? p : null, change24hPct: r?.priceChangePercent !== undefined && Number.isFinite(c) ? c : null };
}

/** The route's answer: a fresh read (kept as the last good one), else the last good read marked stale, else an error.
 *  `produce` is the shared (coalesced) read. */
export async function strkAnswer(tf: StrkTf, produce: () => Promise<StrkChart>, lastGood: ReturnType<typeof strkLastGood>, now: () => number = Date.now): Promise<{ status: number; body: StrkChart | { error: string }; fresh: boolean }> {
  try {
    const c = await produce();
    return { status: 200, body: lastGood.keep(c), fresh: true };
  } catch {
    const old = lastGood.fallback(tf, now());
    return old ? { status: 200, body: old, fresh: false } : { status: 503, body: { error: "STRK price unavailable, retrying" }, fresh: false };
  }
}
