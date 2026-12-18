// The tape-lag rule (pure, so a test can pin it): a terminal tape is behind when its newest stored trade is over
// 2 min old while the market data says the pool traded in the last 5 min. A quiet pool's old newest trade is the
// truth, never a stall.
export const TAPE_LAG_S = 120;
type M5 = { m5: number };
export function tapeLag(newestTradeS: number, stats: { buys: M5; sells: M5 } | null | undefined, nowS = Date.now() / 1000): number | null {
  const m5 = (stats?.buys.m5 ?? 0) + (stats?.sells.m5 ?? 0);
  if (!(m5 > 0)) return null;
  const lag = newestTradeS > 0 ? nowS - newestTradeS : Infinity;
  return lag > TAPE_LAG_S ? lag : null;
}
