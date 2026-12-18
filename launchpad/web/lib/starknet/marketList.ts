// STARKPad's DENSE MARKET LIST (the default Discover view, 2026-12-08): the pure rules.
//   - preset tabs: one tap sets the status filter and the sort the toolbar's two dropdowns hold (no second filter state)
//   - the facts line under each name: pair, age, what the token is, volume and holders. Facts only; unknown is left
//     out of the line (a line with nothing known reads "-"), never guessed
//   - real pages (25 rows): the list is windowed, so a long board never puts hundreds of rows in the page
// The rows themselves come from lib/starknet/marketGrid.ts gridView (same data, same order as the card grid).
import type { MarketItem, MarketSort, MarketStatusFilter } from "./marketGrid";

export type MarketPreset = "trending" | "new" | "top" | "graduating" | "vetted";
export const MARKET_PRESETS: { k: MarketPreset; label: string; status: MarketStatusFilter; sort: MarketSort; hint: string }[] = [
  { k: "trending", label: "Trending", status: "all", sort: "trending", hint: "Ranked by on-chain activity only, no paid boosts" },
  { k: "new", label: "New", status: "all", sort: "new", hint: "Newest first" },
  { k: "top", label: "Top", status: "all", sort: "mcap", hint: "Largest market cap first" },
  { k: "graduating", label: "Graduating", status: "curve", sort: "trending", hint: "On the bonding curve, closest to graduation first" },
  { k: "vetted", label: "Vetted", status: "vetted", sort: "trending", hint: "Vetted launches, ranked by on-chain activity" },
];

/** The preset the two dropdowns currently spell, or null when the visitor set a mix no tab names. */
export function presetOf(status: MarketStatusFilter, sort: MarketSort): MarketPreset | null {
  return MARKET_PRESETS.find((p) => p.status === status && p.sort === sort)?.k ?? null;
}

/** "Graduating" order: furthest along the curve first; unknown progress last, the incoming order kept inside ties. */
export function graduatingOrder<T extends Pick<MarketItem, "curvePct">>(items: readonly T[]): T[] {
  return items
    .map((i, n) => ({ i, n }))
    .sort((a, b) => (a.i.curvePct === null ? (b.i.curvePct === null ? a.n - b.n : 1) : b.i.curvePct === null ? -1 : b.i.curvePct - a.i.curvePct || a.n - b.n))
    .map((x) => x.i);
}

export interface FactsFmt { usd: (n: number) => string; count: (n: number) => string; age: (ms: number) => string }
/** What a token IS, in a few words (shown on every width): launch venue, kind, curve progress, vetted. */
export function factTags(i: Pick<MarketItem, "starkpad" | "kind" | "status" | "curvePct" | "vetted">): string[] {
  const out: string[] = [];
  if (i.starkpad) out.push(i.kind === "utility" ? "STARKPad utility launch" : "STARKPad launch");
  if (i.status === "curve") out.push(i.curvePct === null ? "Bonding curve" : `Curve ${i.curvePct.toFixed(i.curvePct < 10 ? 1 : 0)}%`);
  if (i.vetted) out.push("Vetted");
  return out;
}
/**
 * The facts line: "$TICK / STRK · 2d · STARKPad launch · Vol $1.2K · 312 holders". `withNumbers` false leaves volume and
 * holders out (wide screens show them in their own columns). Unknown parts are dropped; nothing known = "-".
 */
export function factsLine(i: Pick<MarketItem, "symbol" | "quoteSymbol" | "createdAt" | "starkpad" | "kind" | "status" | "curvePct" | "vetted" | "volUsd" | "holders">, f: FactsFmt, withNumbers = true): string {
  const parts: string[] = [];
  if (i.symbol) parts.push(`$${i.symbol}${i.quoteSymbol ? ` / ${i.quoteSymbol}` : ""}`);
  if (i.createdAt > 0) { const a = f.age(i.createdAt); if (a && a !== "-") parts.push(a); }
  parts.push(...factTags(i));
  if (withNumbers) {
    if (i.volUsd !== null && Number.isFinite(i.volUsd)) parts.push(`Vol ${f.usd(i.volUsd)}`);
    if (i.holders !== null && Number.isFinite(i.holders)) parts.push(`${f.count(i.holders)} holder${i.holders === 1 ? "" : "s"}`);
  }
  return parts.length ? parts.join(" · ") : "-";
}

/** Rows per page of the dense list. */
export const LIST_PAGE = 25;
/** Fixed row heights (px): a price tick or a late logo never moves a row. Touch rows are taller (>= 44 px targets). */
export const LIST_ROW_PX = 60;
export const LIST_ROW_TOUCH_PX = 68;

export interface ListPage { page: number; pages: number; from: number; to: number; total: number }
/** The page actually shown for `page` (clamped), 0-based; `from`/`to` are 1-based for "26-50 of 312" (0-0 when empty). */
export function listPage(total: number, page: number, size = LIST_PAGE): ListPage {
  const n = Math.max(0, Math.floor(total) || 0);
  const pages = Math.max(1, Math.ceil(n / size));
  const p = Math.min(pages - 1, Math.max(0, Math.floor(page) || 0));
  return { page: p, pages, from: n ? p * size + 1 : 0, to: Math.min(n, (p + 1) * size), total: n };
}
/** "26-50 of 312"; nothing to show = "-". */
export function listRange(p: ListPage): string {
  return p.total ? `${p.from}-${p.to} of ${p.total.toLocaleString("en-US")}` : "-";
}
