/**
 * THE TOKEN'S OWN TRADES ON ITS CHART, for every chain: one shape the token pages hand to PriceChart,
 * and the pure rules it applies (no I/O, client + server + node tests).
 *
 * - Candles from trades: one tick per trade at its EXACT second (never nudged: a 200-wallet bundle in
 *   one block used to be spread over 200 fake seconds, three 1m candles that never traded).
 * - Indexer candles (GeckoTerminal, Ekubo) lag and miss the newest trades: the trades are folded in
 *   with STARKPad's rule (lib/starknet/chartMerge): every trade inside its candle, a candle with trades
 *   closes at its last trade and takes its wicks from them, buckets the indexer lacks come from the
 *   trades alone, every candle opens at the previous close (no collapsed candles).
 * - Markers: buys and sells per candle (dev wallets apart), sized by USD value.
 *
 * Prices are in the CHART's unit (USD when the chart is in USD, else the quote asset); the caller
 * converts before handing trades over, PriceChart applies the market-cap / denomination scale.
 */
import { mergeFills } from "./starknet/chartMerge";
import { canonical } from "./devWallets";

export interface ChartCandle { time: number; open: number; high: number; low: number; close: number; volume: number }

export interface ChartTrade {
  /** Unix seconds (exact block time). */
  time: number;
  side: "buy" | "sell";
  /** Price per token in the chart's unit. */
  price: number;
  /** Trade size in the chart's unit. */
  value: number;
  /** Trade size in USD when known (sizes the marker); 0 = unknown. */
  valueUsd?: number;
  tokenAmount?: number;
  trader?: string;
  txHash?: string;
}

const ok = (t: ChartTrade) => Number.isFinite(t.time) && t.time > 0 && t.price > 0 && Number.isFinite(t.price);

/** Valid trades, oldest first (stable: same-second trades keep their order). Sources disagree on
 *  order (the Arc v4 sweep and the STARKPad curve answer newest first), so every caller goes through this. */
export function normalizeTrades<T extends ChartTrade>(trades: readonly T[]): T[] {
  const out = trades.filter(ok);
  for (let i = 1; i < out.length; i++) {
    if (out[i].time < out[i - 1].time) {
      return out.map((t, k) => [t, k] as const).sort((a, b) => a[0].time - b[0].time || a[1] - b[1]).map((x) => x[0]);
    }
  }
  return out;
}

/** One bar per trade at its exact second; each opens at the previous trade's price. Same-second
 *  trades share a second (the chart folds them into one bar: open = first, close = last). */
export function tradesToTicks(trades: readonly ChartTrade[]): ChartCandle[] {
  const out: ChartCandle[] = [];
  let prev = 0;
  for (const t of normalizeTrades(trades)) {
    const open = prev || t.price;
    out.push({ time: t.time, open, high: Math.max(open, t.price), low: Math.min(open, t.price), close: t.price, volume: Math.max(0, t.value || 0) });
    prev = t.price;
  }
  return out;
}

/** Candles from an indexer on the chart's bucket grid (floor(time / interval) * interval). An indexer
 *  that labels a bucket off-grid would otherwise get a twin bucket from the merge. */
export function alignCandles(candles: readonly ChartCandle[], interval: number): ChartCandle[] {
  if (!(interval > 1)) return candles.map((c) => ({ ...c }));
  const out: ChartCandle[] = [];
  for (const c of [...candles].sort((a, b) => a.time - b.time)) {
    const time = Math.floor(c.time / interval) * interval;
    const cur = out[out.length - 1];
    if (cur && cur.time === time) {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume;
    } else out.push({ ...c, time });
  }
  return out;
}

/** An indexer's candles with the token's own trades folded in (see the header). */
export function mergeTrades(candles: readonly ChartCandle[], trades: readonly ChartTrade[], interval: number): ChartCandle[] {
  const aligned = alignCandles(candles, interval);
  const fills = normalizeTrades(trades);
  if (!fills.length) return aligned;
  return mergeFills(aligned, fills.map((t) => ({ time: t.time, priceUsd: t.price, valueUsd: Math.max(0, t.value || 0) })), interval);
}

/** Candles bucketed from trades alone (what the chart draws with no indexer): `interval` 0 = the
 *  tick view, one bar per second that traded (same-second trades folded, as the chart draws them). */
export function tradesToCandles(trades: readonly ChartTrade[], interval: number): ChartCandle[] {
  const ticks = tradesToTicks(trades);
  if (!(interval > 0)) interval = 1;
  const out: ChartCandle[] = [];
  for (const t of ticks) {
    const time = Math.floor(t.time / interval) * interval;
    const cur = out[out.length - 1];
    if (cur && cur.time === time) {
      cur.high = Math.max(cur.high, t.high);
      cur.low = Math.min(cur.low, t.low);
      cur.close = t.close;
      cur.volume += t.volume;
    } else out.push({ ...t, time });
  }
  return out;
}

/** The bar a trade lands in: the newest bar opened at or before it (bars ascending). -1 = before all. */
export function barIndexOf(bars: readonly { time: number }[], time: number): number {
  let lo = 0, hi = bars.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time <= time) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
}

export interface MarkerGroup {
  /** Stable id (the chart reports it back on hover). */
  id: string;
  /** The bar's time. */
  time: number;
  side: "buy" | "sell";
  dev: boolean;
  count: number;
  /** Summed size in the chart's unit / in USD (0 when no trade's USD value is known). */
  value: number;
  valueUsd: number;
  /** The largest SINGLE trade's known USD value in the group (0 = none known): what "big trade" is judged on. */
  maxUsd: number;
  /** Newest first. */
  trades: ChartTrade[];
}

/** Trades grouped per bar, side and dev-ness: one marker each (a busy candle stays readable). A trade
 *  outside every bar (`interval` 0 = one-second tick bars) is left out rather than pinned to a bar
 *  that does not hold it. */
export function markerGroups(trades: readonly ChartTrade[], bars: readonly { time: number }[], interval: number, devs?: ReadonlySet<string> | null): MarkerGroup[] {
  const groups = new Map<string, MarkerGroup>();
  if (!bars.length) return [];
  const span = Math.max(1, interval);
  for (const t of normalizeTrades(trades)) {
    const i = barIndexOf(bars, t.time);
    if (i < 0) continue;
    const time = bars[i].time;
    if (t.time >= time + span) continue;
    const dev = !!devs && devs.size > 0 && !!t.trader && devs.has(canonical(t.trader));
    const id = `${time}|${t.side}|${dev ? 1 : 0}`;
    let g = groups.get(id);
    if (!g) {
      g = { id, time, side: t.side, dev, count: 0, value: 0, valueUsd: 0, maxUsd: 0, trades: [] };
      groups.set(id, g);
    }
    g.count++;
    g.value += Math.max(0, t.value || 0);
    g.valueUsd += Math.max(0, t.valueUsd || 0);
    if ((t.valueUsd || 0) > g.maxUsd) g.maxUsd = t.valueUsd || 0;
    g.trades.unshift(t);
  }
  return [...groups.values()].sort((a, b) => a.time - b.time || (a.side === b.side ? Number(a.dev) - Number(b.dev) : a.side === "buy" ? -1 : 1));
}

/** Marker size (lightweight-charts' 0.5-3 scale) by USD value: $1 ~0.7, $100 ~1.4, $10k ~2.1,
 *  capped at 2.6. Without a USD value: by the group's share of the largest group on screen. */
export function markerSize(valueUsd: number, value: number, maxValue: number): number {
  if (valueUsd > 0) return Math.max(0.6, Math.min(2.6, 0.7 + 0.35 * Math.log10(Math.max(1, valueUsd))));
  if (!(maxValue > 0) || !(value > 0)) return 0.8;
  return Math.max(0.6, Math.min(2.4, 0.6 + 1.8 * Math.sqrt(value / maxValue)));
}

/** Trades whose candle is missing or does not contain their price (the check the tests and the
 *  browser check run): each trade must sit in the bar holding its time, low <= price <= high. */
export function tradesOutsideCandles(bars: readonly ChartCandle[], trades: readonly ChartTrade[], interval: number, tol = 1e-9): ChartTrade[] {
  const bad: ChartTrade[] = [];
  const byT = new Map(bars.map((b) => [b.time, b]));
  for (const t of normalizeTrades(trades)) {
    const iv = interval > 0 ? interval : 1;
    const c = byT.get(Math.floor(t.time / iv) * iv);
    const slack = Math.abs(t.price) * tol;
    if (!c || t.price < c.low - slack || t.price > c.high + slack) bad.push(t);
  }
  return bad;
}

/** CONTINUOUS CANDLES (owner 2026-11-11: "charts in timeframes are not working perfectly"). lightweight-charts spaces
 *  bars by index, so a bucket with no trade simply vanished: on a 1m chart two candles an hour apart sat side by side and
 *  read as one minute of trading, and the axis jumped. Every empty bucket between two bars becomes a flat candle at the
 *  previous close (volume 0), and the series runs on to the current bucket (`nowSec`) so the last price is drawn up to now.
 *  Bounded: at most `budget` added bars, newest gaps first (a quiet token's 1m view is not turned into weeks of flat line),
 *  and the live edge is only extended when it is at most `edgeMax` buckets away (under the 120 bars a timeframe opens on,
 *  so the last real candle stays in view; a token quiet for longer simply ends on its last trade). Input ascending, unique times. */
export function fillFlat<C extends { time: number; open: number; high: number; low: number; close: number; volume: number }>(
  bars: readonly C[], sec: number, nowSec?: number, budget = 4000, edgeMax = 100,
): C[] {
  if (!(sec > 0) || bars.length === 0) return bars as C[];
  const flat = (time: number, px: number) => ({ ...bars[0], time, open: px, high: px, low: px, close: px, volume: 0 }) as C;
  let left = budget;
  const tail: C[] = [];
  const last = bars[bars.length - 1];
  if (nowSec !== undefined) {
    const edge = Math.floor(nowSec / sec) * sec;
    const n = Math.round((edge - last.time) / sec);
    if (n > 0 && n <= edgeMax && n <= left) { for (let k = 1; k <= n; k++) tail.push(flat(last.time + k * sec, last.close)); left -= n; }
  }
  // walk back from the newest pair: newer gaps take the budget first
  const rev: C[] = [];
  for (let i = bars.length - 1; i >= 1; i--) {
    rev.push(bars[i]);
    const prev = bars[i - 1];
    const missing = Math.round((bars[i].time - prev.time) / sec) - 1;
    if (missing > 0 && missing <= left) { for (let k = missing; k >= 1; k--) rev.push(flat(prev.time + k * sec, prev.close)); left -= missing; }
  }
  rev.push(bars[0]);
  return rev.reverse().concat(tail);
}

/** House candles (exact: every trade before `asOf`, /api/token/<a>/candles) + the trades at or after `asOf`. Unlike
 *  mergeTrades (an indexer's lagging bucket is REPLACED by the trades in it), a bucket holding both sides COMBINES them:
 *  open from the candle, close from the last trade, high / low over both, volume added. Nothing counted twice. */
export function appendTail(candles: readonly ChartCandle[], tail: readonly ChartTrade[], interval: number): ChartCandle[] {
  const out = alignCandles(candles, interval).map((c) => ({ ...c }));
  const extra = tradesToCandles(normalizeTrades(tail), interval);
  for (const t of extra) {
    const last = out[out.length - 1];
    if (last && last.time === t.time) {
      last.high = Math.max(last.high, t.high);
      last.low = Math.min(last.low, t.low);
      last.close = t.close;
      last.volume = (last.volume || 0) + (t.volume || 0);
    } else if (!last || t.time > last.time) out.push({ ...t });
    else {
      // a tail bucket older than the newest candle (the candles ran past asOf): fold it into its own bucket
      const i = out.findIndex((c) => c.time === t.time);
      if (i >= 0) { const c = out[i]; c.high = Math.max(c.high, t.high); c.low = Math.min(c.low, t.low); c.volume = (c.volume || 0) + (t.volume || 0); }
      else { out.push({ ...t }); out.sort((a, b) => a.time - b.time); }
    }
  }
  return out;
}
