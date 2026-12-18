import type { BoardCard, BoardFlag, BoardLane, BoardMetrics, BoardResult, Lane, RiskLevel } from "@/lib/server/board";

/**
 * Board sorting + filtering, in one place so the page, the columns and the cards agree.
 *
 * Type-only import above: lib/server/board is `server-only`, and `import type` is erased
 * at compile time, so nothing server-side is ever pulled into the bundle (same pattern as
 * ScanPanel importing the scanner's types).
 *
 * Two rules run through everything here:
 *   - UNKNOWN IS NOT ZERO. A card without market data yet must never sort as $0 volume or
 *     be silently dropped by a filter that needs a number it does not have.
 *   - Every comparison is a TOTAL order (address is the final tiebreak), so a poll that
 *     returns identical numbers can never reshuffle a column somebody is reading.
 */

export type { BoardCard, BoardFlag, BoardLane, BoardMetrics, BoardResult, Lane, RiskLevel };

export type SortKey = "age" | "mcap" | "volume" | "txns" | "holders" | "change" | "progress";

export interface SortDef {
  key: SortKey;
  label: string;
  /** null = unknown for this card; unknowns always sink to the bottom, both directions. */
  of: (c: BoardCard) => number | null;
}

export const SORTS: SortDef[] = [
  { key: "age", label: "newest", of: (c) => (c.createdAt > 0 ? c.createdAt : null) },
  { key: "mcap", label: "market cap", of: (c) => c.mcapUsd },
  { key: "volume", label: "24h volume", of: (c) => c.metrics?.volume24hUsd ?? null },
  { key: "txns", label: "24h trades", of: (c) => c.metrics?.txns24h ?? null },
  { key: "holders", label: "holders", of: (c) => (c.metrics && !c.metrics.holdersUnread ? c.metrics.holders : null) },
  { key: "change", label: "24h change", of: (c) => c.metrics?.priceChange24hPct ?? null },
  { key: "progress", label: "progress", of: (c) => c.progressBps },
];

const SORT_BY = new Map(SORTS.map((s) => [s.key, s]));

/** Sort keys worth offering per lane - "progress" is meaningless once a token graduated. */
export function sortsFor(lane: Lane): SortDef[] {
  return SORTS.filter((s) => (s.key === "progress" ? lane !== "graduated" : true));
}

export function sortCards(cards: BoardCard[], key: SortKey, dir: "desc" | "asc" = "desc"): BoardCard[] {
  const def = SORT_BY.get(key) ?? SORTS[0];
  const sign = dir === "asc" ? 1 : -1;
  return [...cards].sort((a, b) => {
    const x = def.of(a);
    const y = def.of(b);
    if (x === null && y === null) return a.address.localeCompare(b.address);
    if (x === null) return 1; // unknown last, whichever way the column is pointed
    if (y === null) return -1;
    if (x !== y) return (x - y) * sign;
    return a.address.localeCompare(b.address);
  });
}

/**
 * Filters. `title` is the contract: it says exactly what the filter tests and what it does
 * with cards whose market data has not arrived, because a filter that quietly hides
 * unknowns is a filter that lies about the size of the market.
 */
export interface FilterDef {
  id: string;
  label: string;
  title: string;
  /** True when the card is kept. */
  test: (c: BoardCard) => boolean;
  /** True when the test depends on market data, so the UI can say how many are unrated. */
  needsMetrics?: boolean;
}

export const FILTERS: FilterDef[] = [
  {
    id: "safe",
    label: "no red flags",
    title: "Hides cards with a red flag: blocklisted, LP not locked or already unlockable, dev holding 10%+, top holder 20%+, or a tax over the on-chain cap.",
    test: (c) => c.risk !== "bad",
  },
  {
    id: "kyc",
    label: "KYC",
    title: "Creator identity attested by the platform. An owner attestation, not on-chain identity.",
    test: (c) => c.kyc,
  },
  {
    id: "burn",
    label: "LP burned",
    title: "LP tokens burned, so the pool can never be pulled. Curve tokens are excluded: their LP does not exist until they graduate.",
    test: (c) => c.lpMode === "burn" && !(c.mode === "CURVE" && !c.graduated),
  },
  {
    id: "dev",
    label: "dev under 5%",
    title: "Creator wallet holds under 5% of supply, read on-chain on this pass.",
    test: (c) => c.devHoldsBps < 500,
  },
  {
    id: "traded",
    label: "traded 24h",
    title: "At least one trade in the last 24h. Cards whose market data has not loaded yet are kept, not hidden.",
    test: (c) => !c.enriched || (c.metrics?.txns24h ?? 0) > 0,
    needsMetrics: true,
  },
];

export function applyFilters(cards: BoardCard[], active: Set<string>): BoardCard[] {
  if (active.size === 0) return cards;
  const on = FILTERS.filter((f) => active.has(f.id));
  return cards.filter((c) => on.every((f) => f.test(c)));
}

export function searchCards(cards: BoardCard[], q: string): BoardCard[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return cards;
  return cards.filter(
    (c) => c.symbol.toLowerCase().includes(needle) || c.name.toLowerCase().includes(needle) || c.address.toLowerCase().includes(needle),
  );
}

/* ------------------------------------------------------------------ formatting */

/** Compact age for a dense card: "42s" / "18m" / "5h" / "12d". "-" when unknown. */
export function fmtShortAge(unixSec: number): string {
  if (!unixSec || !Number.isFinite(unixSec)) return "-";
  const d = Date.now() / 1000 - unixSec;
  if (d < 0) return "-";
  if (d < 60) return `${Math.floor(d)}s`;
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

/** A signed percent with its sign, always: "+12.4%" / "-3.1%". */
export function fmtSignedPct(n: number): string {
  if (!Number.isFinite(n)) return "-";
  const v = Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1);
  return `${n > 0 ? "+" : ""}${v}%`;
}

/** A count, compacted only when it needs it - "48", "1.2K". */
export function fmtCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

/** One word for each severity, for the risk dot's label and tooltip.
 *  The CLASS names that go with them live in components/BoardCard.tsx: Tailwind's content
 *  globs are ./app and ./components only, so a utility class written in lib/ is never
 *  emitted into the stylesheet and silently renders as nothing. */
export const RISK_WORD: Record<RiskLevel, string> = {
  ok: "clear",
  warn: "caution",
  bad: "red flag",
  unknown: "unknown",
};
