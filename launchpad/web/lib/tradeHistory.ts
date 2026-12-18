// How much of a token's trade history the trade store holds (lib/server/tradeStore.ts), as the
// trade routes report it, and the one label every page prints for it. UNTESTED IS NOT CLEAN: a
// history still being read says "Syncing (x%)" and is never presented as the whole history.

export interface TradeHistory {
  /** the stored trades are the token's whole history (to the newest indexed block) */
  complete: boolean;
  /** 0..1 of the history read; null = unknown (the source only serves recent trades) */
  progress: number | null;
  /** "full" = launch-to-head history; "recent" = what the source serves, kept from first index */
  scope: "full" | "recent";
  /** oldest stored trade (unix s), 0 = none */
  since: number;
  /** last successful index run (ms), 0 = never */
  syncedAt: number;
  /** the backfill stopped at the row cap */
  truncated?: boolean;
  error?: string;
}

const day = (unix: number) => new Date(unix * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** The chip a trade list shows for its coverage; null = the whole history is there. */
export function historyLabel(h: TradeHistory | null | undefined, syncing?: boolean): { text: string; title: string } | null {
  if (!h) return null;
  if (h.scope === "recent") {
    if (syncing || !h.syncedAt) return { text: "Syncing…", title: "The first read of this token's trades is on its way." };
    return { text: h.since ? `Recent trades · since ${day(h.since)}` : "Recent trades", title: "This source serves only recent trades: the list holds every trade indexed since then, not the token's whole history." };
  }
  if (h.truncated) {
    return { text: h.since ? `Newest trades · since ${day(h.since)}` : "Newest trades only", title: "This token has more trades than the index keeps: older ones are not shown." };
  }
  if (h.complete) return null;
  const pct = Math.max(0, Math.min(99, Math.floor((h.progress ?? 0) * 100)));
  return { text: `Syncing (${pct}%)`, title: "Reading this token's full trade history from the chain. Older trades are still loading; new ones are live." };
}
