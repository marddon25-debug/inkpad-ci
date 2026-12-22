// What a board card shows beyond the token list, from the token's own market read. Pure; tested in
// scripts/inkpad-site.test.mjs. A figure that did not read is null, never 0.
export const INK_BOARD_MAX = 60;
export interface InkBoardStat { volume24hUsd: number | null; holders: number | null; createdAt: number | null; changePct: number | null }

export function inkBoardStat(
  /** `usdUnread`: there were trades, but what the coin they were paid in is worth did not read */
  m: { volume24hUsd: number; holders: number; priceChange24hPct: number; tradesUnread: boolean; holdersUnread: boolean; usdUnread?: boolean } | null,
  createdAt: number | null,
): InkBoardStat {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    volume24hUsd: m && !m.tradesUnread && !m.usdUnread ? num(m.volume24hUsd) : null,
    changePct: m && !m.tradesUnread ? num(m.priceChange24hPct) : null,
    holders: m && !m.holdersUnread ? num(m.holders) : null,
    createdAt: createdAt && createdAt > 0 ? createdAt : null,
  };
}

/** The last 24 hours from a token's landed trades (oldest or newest first): volume in the quote asset, and the price
 *  move in percent from the last trade before the window (else the first in it) to the newest. No trade in 24 h is a
 *  measured 0 of both, not an unknown. */
export function inkTape24h(trades: readonly { time: number; priceBase: number; baseAmount: number }[], now: number): { volumeBase: number; changePct: number } {
  const asc = [...trades].sort((a, b) => a.time - b.time);
  const cut = now - 86_400;
  const last24 = asc.filter((t) => t.time >= cut);
  if (last24.length === 0) return { volumeBase: 0, changePct: 0 };
  const before = asc.filter((t) => t.time < cut);
  const from = (before.length ? before[before.length - 1] : last24[0]).priceBase;
  const to = last24[last24.length - 1].priceBase;
  return { volumeBase: last24.reduce((s, t) => s + (t.baseAmount > 0 ? t.baseAmount : 0), 0), changePct: from > 0 && to > 0 ? (to / from - 1) * 100 : 0 };
}
