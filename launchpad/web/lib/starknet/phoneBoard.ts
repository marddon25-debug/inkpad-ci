// STARKPad's phone token list (owner 2026-12-12: a phone-first list, one row per token, in STARKPad's own colours):
// the rules behind components/starknet/PhoneBoard.tsx, Discover's layout under 768 px (desktop keeps the card grid).
// The chips, "Heating up", the row's source and its 24 h price line. Pure, type-only imports:
// scripts/starkpad-phone-board.test.mjs. Unknown reads "-"; a price line is drawn from recorded prices only.
import type { MarketItem, MarketSection, MarketSort, MarketStatusFilter } from "./marketGrid";

/** Discover's phone layout from 0 to this width (Tailwind's md: 768 px and up keeps the desktop grid). */
export const PHONE_MAX_PX = 767;
/** Rows per page on a phone ("Show more" adds the next page; the list never holds the whole board at once). */
export const PHONE_PAGE = 30;
/** The phone search box's hint (the page's one search, components/TerminalSearch.tsx). */
export const PHONE_SEARCH_PLACEHOLDER = "Search token, ticker or address";
/** "Heating up": a token needs at least this much landed 24 h volume (USD) to count (a gain on dust is not heat). */
export const HEAT_MIN_VOL_USD = 500;

export type PhoneChip = "trending" | "top" | "heating" | "new" | "graduating" | "vetted" | "starkpad" | "utility" | "memes" | "watchlist" | "tek";
export interface PhoneChipDef { k: PhoneChip; label: string; hint: string; status: MarketStatusFilter; sort: MarketSort; section: MarketSection | "tek"; heat?: boolean }

/** The chips, in order. Each only sets the board's existing filters (status, sort, section), plus "Heating up". */
export const PHONE_CHIPS: readonly PhoneChipDef[] = [
  { k: "trending", label: "Trending", hint: "Ranked by on-chain activity only, no paid boosts", status: "all", sort: "trending", section: "all" },
  { k: "top", label: "Top pairs", hint: "Largest market cap first", status: "all", sort: "mcap", section: "all" },
  { k: "heating", label: "Heating up", hint: "Biggest 1h (else 24h) gainers with real 24h volume", status: "all", sort: "trending", section: "all", heat: true },
  { k: "new", label: "New launches", hint: "Newest first", status: "all", sort: "new", section: "all" },
  { k: "graduating", label: "Graduating", hint: "On the bonding curve, closest to graduation first", status: "curve", sort: "trending", section: "all" },
  { k: "vetted", label: "Vetted", hint: "Vetted launches, ranked by on-chain activity", status: "vetted", sort: "trending", section: "all" },
  { k: "starkpad", label: "STARKPad launches", hint: "Launched on STARKPad", status: "all", sort: "trending", section: "starkpad" },
  { k: "utility", label: "Utility", hint: "Utility launches", status: "all", sort: "trending", section: "utility" },
  { k: "memes", label: "Memes", hint: "Meme launches", status: "all", sort: "trending", section: "memes" },
  { k: "watchlist", label: "Watchlist", hint: "Tokens you starred", status: "all", sort: "trending", section: "watchlist" },
  { k: "tek", label: "STARKs Ecosystem", hint: "Projects reviewed by the STARKPad team", status: "all", sort: "trending", section: "tek" },
];

/** The chip the filters currently spell; null = a mix set in the filter panel that no chip names. */
export function phoneChipOf(status: MarketStatusFilter, sort: MarketSort, section: MarketSection | "tek", heat: boolean): PhoneChip | null {
  return PHONE_CHIPS.find((c) => c.status === status && c.sort === sort && c.section === section && !!c.heat === heat)?.k ?? null;
}

/** "Heating up": tokens with at least `minVol` of 24 h volume that gained over the last hour (else, when the hour is
 *  unknown, the last day), biggest gain first; ties by volume. Never a "Not effectively locked" row. */
export function heatingUp<T extends Pick<MarketItem, "token" | "ch24h" | "volUsd" | "lpLock">>(items: readonly T[], ch1hOf: (token: string) => number | null | undefined, minVol = HEAT_MIN_VOL_USD): T[] {
  const fin = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
  return items
    .map((i, n) => { const h = ch1hOf(i.token); return { i, n, s: fin(h) ? h : fin(i.ch24h) ? i.ch24h : null }; })
    .filter((x) => x.s !== null && x.s > 0 && fin(x.i.volUsd) && x.i.volUsd >= minVol && x.i.lpLock !== "not-effective")
    .sort((a, b) => (b.s as number) - (a.s as number) || (b.i.volUsd as number) - (a.i.volUsd as number) || a.n - b.n)
    .map((x) => x.i);
}

/** Where a row's token trades, in a word: STARKPad's own launches, Qubyt's, and every other listed token (Ekubo pools). */
export function sourceLabel(i: Pick<MarketItem, "starkpad" | "source">): string {
  if (i.starkpad || i.source === "starkpad" || i.source === "curve") return "STARKPad";
  if (i.source === "qubyt") return "Qubyt";
  return "Ekubo";
}

type Pt = readonly [number, number];
/** The last 24 h of a recorded price history, for the row's small line: the points inside the window, led by the last
 *  price before it (re-timed to the window's start: the price then). Fewer than two points = null (no line drawn).
 *  Times in unix seconds (milliseconds are read as such). */
export function spark24h(pts: readonly Pt[] | null | undefined, nowSec = Math.floor(Date.now() / 1000), secs = 86_400): [number, number][] | null {
  if (!Array.isArray(pts)) return null;
  const ok = pts
    .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0)
    .map((p) => [p[0] > 1e12 ? p[0] / 1000 : p[0], p[1]] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const edge = nowSec - secs;
  const inWin = ok.filter((p) => p[0] >= edge && p[0] <= nowSec + 300);
  const before = ok.filter((p) => p[0] < edge).pop();
  const out: [number, number][] = before ? [[edge, before[1]], ...inWin] : inWin;
  return out.length >= 2 ? out : null;
}

/** A row's 24 h change colour: up green, down coral-red, flat or unknown grey. */
export const changeTone = (v: number | null): "up" | "down" | "flat" => (v === null || !Number.isFinite(v) || Math.abs(v) < 0.05 ? "flat" : v > 0 ? "up" : "down");
