// /api/terminal answers WITHOUT their tick candles unless asked (2026-12-07 perf audit): a Starknet token's answer was
// 1.07 MB, 819 KB of it 4,994 candles that no client reads (the terminal page draws from /api/starknet/chart, GT OHLCV
// and the trades; the bundle pages and the board prefetch read trades/stats only), polled every 5 s per viewer.
// `?candles=1` keeps the old shape for anything that still wants them. Pure: scripts/terminalPayload.test.mjs.
export function wantsCandles(sp: URLSearchParams): boolean {
  return sp.get("candles") === "1";
}

/** `data` as sent: `candles` emptied (the field stays, an empty list) unless the request asked for them. */
export function terminalPayload<T extends { candles?: unknown }>(data: T, sp: URLSearchParams): T {
  if (wantsCandles(sp) || !data || !Array.isArray(data.candles) || data.candles.length === 0) return data;
  return { ...data, candles: [] };
}
