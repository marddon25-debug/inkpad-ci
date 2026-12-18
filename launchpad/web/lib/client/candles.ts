import type { Candle } from "@/components/PriceChart";

/**
 * Candles, built in the browser from the trade feed.
 *
 * /api/token/[a]/candles is `getTrades()` reshaped one-bar-per-trade - the same scan and
 * the same bytes, fetched a second time on every poll. The token page now fetches the
 * trades once and reshapes them here, which removes one request per poll and one
 * server-side log scan per poll, and changes nothing on screen: this is a faithful port of
 * the server's getCandles, so PriceChart still receives the per-trade bars it aggregates
 * into whatever timeframe the reader picks.
 */

export interface TradePoint {
  time: number; // unix seconds
  priceBase: number;
  baseAmount: number;
}

export function tradesToCandles(trades: TradePoint[]): Candle[] {
  const out: Candle[] = [];
  let prevClose = 0;
  let lastTime = 0;
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    const open = i === 0 ? t.priceBase : prevClose;
    const close = t.priceBase;
    // Two trades in one block share a timestamp; lightweight-charts needs them strictly
    // ascending, so the later one is nudged a second forward (what the server did too).
    let time = t.time;
    if (time <= lastTime) time = lastTime + 1;
    lastTime = time;
    out.push({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: t.baseAmount });
    prevClose = close;
  }
  return out;
}
