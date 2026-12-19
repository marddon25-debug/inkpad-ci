// What a board card shows beyond the token list, from the token's own market read. Pure; tested in
// scripts/inkpad-site.test.mjs. A figure that did not read is null, never 0.
export const INK_BOARD_MAX = 60;
export interface InkBoardStat { volume24hUsd: number | null; holders: number | null; createdAt: number | null; changePct: number | null }

export function inkBoardStat(
  m: { volume24hUsd: number; holders: number; priceChange24hPct: number; tradesUnread: boolean; holdersUnread: boolean } | null,
  createdAt: number | null,
): InkBoardStat {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    volume24hUsd: m && !m.tradesUnread ? num(m.volume24hUsd) : null,
    changePct: m && !m.tradesUnread ? num(m.priceChange24hPct) : null,
    holders: m && !m.holdersUnread && m.holders > 0 ? m.holders : null,
    createdAt: createdAt && createdAt > 0 ? createdAt : null,
  };
}
