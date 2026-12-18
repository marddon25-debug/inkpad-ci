// The terminal Trades table's small pure rules (owner 2026-12-09: "trades needs to be designed better"): the short
// age label, the hover date and time, and the size bar behind a row's USD value. Pure, no imports, so
// scripts/terminal-tape-design.test.mjs runs it as is. Only landed trades reach the tape; nothing here adds a row.

/**
 * The tape's short age from lib/format's timeAgo text: "8m ago" -> "8m", "45s ago" -> "45s", "just now" -> "now",
 * unknown ("") -> "-". It wraps timeAgo's own output, so the thresholds stay in one place and timeAgo is untouched
 * for its other callers. A time ahead of this clock ("in 2m") is still a landed trade: "now".
 */
export function shortAge(ago: string): string {
  if (!ago) return "-";
  if (ago === "just now" || ago.startsWith("in ")) return "now";
  return ago.replace(/ ago$/, "");
}

/** The full local date and time for the Time cell's title; undefined (no title) when the time is unknown. */
export function tapeWhen(unixSec: number): string | undefined {
  if (!unixSec || !Number.isFinite(unixSec)) return undefined;
  return new Date(unixSec * 1000).toLocaleString();
}

/** The size bar's width limits, in percent of the USD cell. */
export const SIZE_BAR_MIN = 4;
export const SIZE_BAR_MAX = 100;

/** The largest KNOWN USD value among the listed rows; 0 when none is known. One pass: call it once per render. */
export function maxKnownUsd(rows: readonly { valueUsd: number }[]): number {
  let max = 0;
  for (const r of rows) if (Number.isFinite(r.valueUsd) && r.valueUsd > max) max = r.valueUsd;
  return max;
}

/**
 * A row's size bar width, in percent of the USD cell: square-root scale against the largest trade listed, clamped
 * to SIZE_BAR_MIN..SIZE_BAR_MAX. 0 = no bar: this row's USD value (or the list's largest) is unknown, and an unread
 * value must not draw as a small trade.
 */
export function sizeBarPct(usd: number, maxUsd: number): number {
  if (!Number.isFinite(usd) || !(usd > 0) || !Number.isFinite(maxUsd) || !(maxUsd > 0)) return 0;
  const pct = Math.round(Math.sqrt(usd / maxUsd) * 1000) / 10;
  return Math.min(SIZE_BAR_MAX, Math.max(SIZE_BAR_MIN, pct));
}
