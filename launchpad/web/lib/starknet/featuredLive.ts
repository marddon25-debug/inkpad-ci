// The live Featured row on STARKPad's Discover (owner 2026-12-10: "this section needs to be attractive, not sleepy"):
// the pure rules behind components/starknet/FeaturedCard.tsx, FeaturedSide.tsx, TekVettedSection.tsx and their hooks
// (components/starknet/featuredFx.ts). Real data only: a flash is a figure that really moved between two reads (a
// landed trade's pushed tick, or a new poll of the board), never a timer or a made-up move; unknown reads "-".
// Under prefers-reduced-motion every flash is a still tint instead (fxClass). Pure, no imports:
// scripts/starkpad-featured-live.test.mjs.

export type TickDir = "up" | "down";
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const key = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };

/** Which way a live figure moved between two reads; null when either read is unknown or nothing changed. */
export function tickDir(prev: number | null | undefined, next: number | null | undefined): TickDir | null {
  if (!fin(prev) || !fin(next) || prev === next) return null;
  return next > prev ? "up" : "down";
}

/** How long a moved figure stays flagged (ms). The CSS keyframes (components/starknet/featured.module.css) last as long. */
export const TICK_MS = 1_200;
/** How long a Trending row whose numbers changed stays flagged (ms). */
export const ROW_MS = 1_400;

/** The CSS module class of a flash. Moving: two identical keyframes ("A" / "B") alternated by the move count, so a
 *  back-to-back move restarts it. Reduced motion: the still tint ("Still"), no animation. Idle: "". */
export type FxClass = "" | `${"up" | "down" | "rowUp" | "rowDown"}${"A" | "B" | "Still"}`;
export function fxClass(dir: TickDir | null | undefined, n: number, reduced: boolean, kind: "figure" | "row" = "figure"): FxClass {
  if (dir !== "up" && dir !== "down") return "";
  const base = kind === "row" ? (dir === "up" ? "rowUp" : "rowDown") : dir;
  return `${base}${reduced ? "Still" : Math.abs(Math.trunc(n)) % 2 ? "B" : "A"}`;
}

/** A share as the cards print it: "87%", "4.5%"; unknown reads "-". */
export function pctLabel(p: number | null | undefined): string {
  return fin(p) ? `${p.toFixed(p < 10 ? 1 : 0)}%` : "-";
}

/** How long ago a unix-second time was: "just now", "42s ago", "4m ago", "3h ago", "2d ago". Unknown, zero, or more
 *  than a minute in the future (a wrong clock) reads "-". */
export function sinceLabel(unixSec: number | null | undefined, nowMs: number = Date.now()): string {
  if (!fin(unixSec) || unixSec <= 0) return "-";
  const s = Math.floor(nowMs / 1000 - unixSec);
  if (s < -60) return "-";
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** A recent trade (within this many seconds) keeps the hero's last-trade dot green; older, it is grey. */
export const FRESH_TRADE_S = 15 * 60;
export const freshTrade = (unixSec: number | null | undefined, nowMs: number = Date.now()): boolean =>
  fin(unixSec) && unixSec > 0 && nowMs / 1000 - unixSec <= FRESH_TRADE_S;

/** Each row's 24h volume as a share of the list's largest, 0-100: the Trending block's depth bars. Unknown, zero or
 *  negative volume is null (no bar), and so is every row when no row has volume. */
export function volShares(vols: readonly (number | null | undefined)[]): (number | null)[] {
  let max = 0;
  for (const v of vols) if (fin(v) && v > max) max = v;
  return vols.map((v) => (fin(v) && v > 0 && max > 0 ? Math.min(100, (v / max) * 100) : null));
}

/** What a Trending row is compared on between two reads: market cap and 24h change. */
export interface RowSnap { m: number | null; c: number | null }
export interface RowIn { token: string; mcapUsd: number | null; ch24h: number | null }
export const rowSnaps = (rows: readonly RowIn[]): Map<string, RowSnap> => new Map(rows.map((r) => [key(r.token), { m: r.mcapUsd, c: r.ch24h }]));
/** The rows whose figures changed since the previous read (`prev` null = the first read: nothing), by token key: the
 *  market cap's direction, else the 24h change's. A token not on the previous read never flashes. */
export function rowChanges(prev: ReadonlyMap<string, RowSnap> | null, rows: readonly RowIn[]): Map<string, TickDir> {
  const out = new Map<string, TickDir>();
  if (!prev) return out;
  for (const r of rows) {
    const k = key(r.token);
    const a = prev.get(k);
    if (!a) continue;
    const d = tickDir(a.m, r.mcapUsd) ?? tickDir(a.c, r.ch24h);
    if (d) out.set(k, d);
  }
  return out;
}
export const rowKey = key;

/** The last point of a price line's path ("M0.0,21.5L...L100.0,27.5", lib/starknet/sparkPath.ts) as a share of its box:
 *  where the hero's live dot sits. Null when the path has no point. */
export function sparkEnd(line: string, w = 100, h = 32): { x: number; y: number } | null {
  const m = /(-?[\d.]+),(-?[\d.]+)\s*$/.exec(line ?? "");
  if (!m) return null;
  const x = Number(m[1]), y = Number(m[2]);
  if (!fin(x) || !fin(y) || !(w > 0) || !(h > 0)) return null;
  return { x: Math.max(0, Math.min(100, (x / w) * 100)), y: Math.max(0, Math.min(100, (y / h) * 100)) };
}

/** The hero card's quick buys, in STRK (TerminalBoard's presets): ?buy= opens the token page's swap box on Buy with
 *  that amount filled in. Nothing is signed or sent from the card. */
export const QUICK_BUY_STRK = [10, 50, 100] as const;
export const quickBuyHref = (token: string, strk: number) => `/terminal/${token}?chain=starknet&buy=${strk}`;
