// What a board card shows beyond the token list, from the token's own market read. Pure; tested in
// scripts/inkpad-site.test.mjs. A figure that did not read is null, never 0.
/** The newest so many tokens have these figures. (They cost no question of their own any more, only room in the answer:
 *  it was 60, and every older token stood there with "-", however much it traded.) */
export const INK_BOARD_MAX = 500;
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

/** Which addresses (lower case) do not count as holders of `t`: `plumbing` (the pads, the pool manager, the platform's own
 *  wallets) and the token's own contracts. The wallet that launched it counts when it holds some, also when it is one of the
 *  platform's: those tokens were bought. */
export function inkNoHolder(plumbing: ReadonlySet<string>, t: { address: string; pool: string; vault: string; quote: string; creator: string }): (address: string) => boolean {
  const own = [t.address, t.pool, t.vault, t.quote].map((a) => a.toLowerCase()), maker = t.creator.toLowerCase();
  return (a) => own.includes(a) || (a !== maker && plumbing.has(a));
}
