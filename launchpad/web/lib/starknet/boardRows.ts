// One row shape for the Discover terminal board: other launchpads' tokens and STARKPad's own launches.
// Pure (no fetch, no React) so the server, the board and the tests share it. Unknown is null ("-").
// (imports: two pure, import-free modules; tests load this file through scripts/ts-esm-hook.mjs)
import { boardTrendInput, trendingScore } from "./trendingScore";
import { isPinnedFeatured, PINNED_FEATURED } from "./featuredTokens";
import { hideImpersonators } from "./tokenSearch";

/** Price change over the last `secs`, from a [unix sec, price] history (oldest first):
 *  last price vs the last point at or before now - secs. No point that old = unknown (null). */
export function changeOver(hist: readonly (readonly [number, number])[], secs: number, nowSec = Math.floor(Date.now() / 1000)): number | null {
  if (!hist.length) return null;
  const last = hist[hist.length - 1][1];
  const edge = nowSec - secs;
  let ref: number | null = null;
  for (const [t, p] of hist) {
    if (t <= edge) ref = p;
    else break;
  }
  if (ref === null || !(ref > 0) || !(last > 0)) return null;
  return (last / ref - 1) * 100;
}

export type BoardSource = "starkpad" | "launchy" | "qubyt" | "featured";
export interface BoardRow {
  token: string; symbol: string; name: string; logo?: string; source: BoardSource; quoteSymbol: string;
  priceUsd: number | null; ch5m: number | null; ch1h: number | null; ch6h: number | null; ch24h: number | null;
  volUsd: number | null; liqUsd: number | null; mcapUsd: number | null; txns: number | null; holders: number | null;
  /** ms */ createdAt: number; /** unix sec */ lastTradeAt: number | null;
  /** STARKPad launches: share of the pooled supply bought so far; LP locked (always, on STARKPad) */
  soldPct?: number | null; lpLocked?: boolean; official?: boolean;
  /** STARKPad launches: the lock check (live-contract audit H-1): "not-effective" is flagged and never trending;
   *  "unknown" shows "-" (lpLocked false). Absent = locked by construction or not read. */
  lpLock?: "locked" | "not-effective" | "unknown";
  /** the Utility section only (lib/starknet/vetting.ts splitTableRows) */
  vet?: "vetted" | "unvetted";
}

export interface ExtIn {
  token: string; name: string; symbol: string; logo: string; quoteSymbol: string;
  mcapUsd: number | null; volume24hUsd: number | null; change24hPct: number | null; holders: number | null; trades24h: number | null;
  createdAt: number; lastTradeAt: number | null; spark: [number, number][];
  ch5m?: number | null; ch1h?: number | null; ch6h?: number | null;
  /** Qubyt (qubyt.fun) tokens; absent = Launchy */
  pad?: "qubyt";
}
export interface OwnIn {
  token: string; name: string; symbol: string; quoteSymbol: string; createdAt: number; official?: boolean;
  live?: { priceUsd: number; mcapUsd: number; liquidityUsd: number; soldPct: number } | null;
  profile?: { image?: string };
  /** From the market reader's cache; null / absent = not read yet (unknown, shown "-"). */
  activity?: { lastTradeAt: number | null; trades24h: number; vol24Usd: number; holders?: number | null } | null;
  lpLock?: "locked" | "not-effective" | "unknown";
}

const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return a.toLowerCase() === b.toLowerCase(); } };
const pos = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);

/** Unified rows. USD price of another pad's token: its last trade in STRK x the STRK price
 *  (other quote assets have no USD price here: "-"). A launch whose cap reads under $1 is an
 *  unpriced pair, not a $0 token: "-". */
/** A STARKPad launch past the board's live slice (the board API's `older`: names only). */
export interface OlderIn { token: string; symbol: string; name: string; createdAt: number }

/** `older`: the rest of STARKPad's launches past the live slice (2026-12-07 audit L2: only the newest 30 had rows, so
 *  launch #31 dropped out of every tab and out of search). Each is a STARKPad row with its numbers unknown ("-"). */
export function boardRows(ext: readonly ExtIn[], own: readonly OwnIn[], featured: readonly string[], strkUsd: number, nowSec = Math.floor(Date.now() / 1000), older: readonly OlderIn[] = []): BoardRow[] {
  const rows: BoardRow[] = [];
  for (const t of ext) {
    const last = t.spark.length ? t.spark[t.spark.length - 1][1] : null;
    const priceUsd = t.quoteSymbol === "STRK" && last && strkUsd > 0 ? last * strkUsd : null;
    rows.push({
      token: t.token, symbol: t.symbol, name: t.name, logo: t.logo || undefined, quoteSymbol: t.quoteSymbol,
      source: featured.some((f) => same(f, t.token)) ? "featured" : t.pad === "qubyt" ? "qubyt" : "launchy",
      priceUsd: pos(priceUsd),
      ch5m: t.ch5m !== undefined ? t.ch5m : changeOver(t.spark, 300, nowSec),
      ch1h: t.ch1h !== undefined ? t.ch1h : changeOver(t.spark, 3600, nowSec),
      ch6h: t.ch6h !== undefined ? t.ch6h : changeOver(t.spark, 21600, nowSec),
      ch24h: t.change24hPct, volUsd: t.volume24hUsd, liqUsd: null, mcapUsd: pos(t.mcapUsd), txns: t.trades24h, holders: t.holders,
      createdAt: t.createdAt, lastTradeAt: t.lastTradeAt,
    });
  }
  for (const l of own) {
    const mcap = l.live && l.live.mcapUsd >= 1 ? l.live.mcapUsd : null;
    rows.push({
      token: l.token, symbol: l.symbol, name: l.name, logo: l.profile?.image, quoteSymbol: l.quoteSymbol, source: "starkpad", official: l.official,
      priceUsd: mcap ? pos(l.live!.priceUsd) : null, ch5m: null, ch1h: null, ch6h: null, ch24h: null,
      volUsd: l.activity ? l.activity.vol24Usd : null, liqUsd: l.live && l.live.liquidityUsd >= 0.5 ? l.live.liquidityUsd : null, mcapUsd: mcap, txns: l.activity ? l.activity.trades24h : null, holders: l.activity?.holders ?? null,
      createdAt: l.createdAt, lastTradeAt: l.activity?.lastTradeAt ?? null, soldPct: l.live ? l.live.soldPct : null, lpLocked: !l.lpLock || l.lpLock === "locked",
      ...(l.lpLock && l.lpLock !== "locked" ? { lpLock: l.lpLock } : {}),
    });
  }
  for (const o of older) {
    if (!o?.token || rows.some((r) => r.source === "starkpad" && same(r.token, o.token))) continue;
    rows.push({
      token: o.token, symbol: o.symbol, name: o.name, quoteSymbol: "", source: "starkpad",
      priceUsd: null, ch5m: null, ch1h: null, ch6h: null, ch24h: null, volUsd: null, liqUsd: null, mcapUsd: null, txns: null, holders: null,
      createdAt: o.createdAt, lastTradeAt: null, soldPct: null, lpLocked: true,
    });
  }
  // Owner 2026-12-12: only the real STARKPerps / $STARKPAD are listed; their look-alikes (ours and the other pads') never
  // reach a list, search or the bar (lib/starknet/tokenSearch.ts hideImpersonators). Their own pages still open.
  return hideImpersonators(rows);
}

/** Trending (owner 2026-12-12): lib/starknet/trendingScore.ts, organic on-chain activity only, no paid boosts and no
 *  featured boost. null = too little read to rank (sorted last). */
export function trendingOf(r: BoardRow, nowSec = Math.floor(Date.now() / 1000)): number | null {
  return trendingScore(boardTrendInput(r), nowSec).score;
}
/** The same score as a number (unscored = -1, below every scored row). */
export function trendScore(r: BoardRow, nowSec = Math.floor(Date.now() / 1000)): number {
  return trendingOf(r, nowSec) ?? -1;
}

export type BoardTab = "trending" | "new" | "gainers" | "volume" | "starkpad";
export type SortKey = "trend" | "price" | "ch5m" | "ch1h" | "ch6h" | "ch24h" | "vol" | "liq" | "mcap" | "txns" | "holders" | "age";
export interface BoardFilter { q: string; minLiq: number; minVol: number; maxAgeH: number; hideNoLiq: boolean }

const val = (r: BoardRow, k: SortKey, now: number): number | null => {
  switch (k) {
    case "trend": return r.lpLock === "not-effective" ? null : trendingOf(r, now);
    case "price": return r.priceUsd;
    case "ch5m": return r.ch5m;
    case "ch1h": return r.ch1h;
    case "ch6h": return r.ch6h;
    case "ch24h": return r.ch24h;
    case "vol": return r.volUsd;
    case "liq": return r.liqUsd;
    case "mcap": return r.mcapUsd;
    case "txns": return r.txns;
    case "holders": return r.holders;
    case "age": return r.createdAt ? -r.createdAt : null; // "newest first" is the high end
  }
};

export const TAB_SORT: Record<BoardTab, SortKey> = { trending: "trend", new: "age", gainers: "ch24h", volume: "vol", starkpad: "age" };

/** Tab + filters + sort. Unknown values always sort last, whichever direction. */
export function viewRows(rows: readonly BoardRow[], tab: BoardTab, f: BoardFilter, sort: SortKey, desc: boolean, nowMs = Date.now()): BoardRow[] {
  const now = Math.floor(nowMs / 1000);
  const term = f.q.trim().toLowerCase().replace(/^\$/, "");
  const hex = term.startsWith("0x") && term.length > 5 ? term.replace(/^0x0*/, "0x") : "";
  const out = rows.filter((r) => {
    if (tab === "starkpad" && r.source !== "starkpad") return false;
    if (tab === "trending" && r.lpLock === "not-effective") return false; // H-1: never trending
    if (tab === "gainers" && !(r.ch24h !== null && r.ch24h > 0)) return false;
    if (tab === "new" && r.createdAt && nowMs - r.createdAt > 7 * 86_400_000) return false;
    if (term && !(r.symbol.toLowerCase().includes(term) || r.name.toLowerCase().includes(term) || (hex && r.token.toLowerCase().replace(/^0x0*/, "0x").includes(hex)))) return false;
    if (f.minLiq > 0 && !((r.liqUsd ?? 0) >= f.minLiq)) return false;
    if (f.minVol > 0 && !((r.volUsd ?? 0) >= f.minVol)) return false;
    if (f.maxAgeH > 0 && !(r.createdAt && nowMs - r.createdAt <= f.maxAgeH * 3_600_000)) return false;
    if (f.hideNoLiq && !((r.liqUsd ?? 0) >= 0.5) && !((r.volUsd ?? 0) > 0)) return false;
    return true;
  });
  const keyed = out.map((r) => ({ r, v: val(r, sort, now) }));
  keyed.sort((a, b) => (a.v === null ? (b.v === null ? 0 : 1) : b.v === null ? -1 : desc ? b.v - a.v : a.v - b.v));
  return keyed.map((x) => x.r);
}

/** Trending, owner 2026-12-12: $STARKPAD then STARKPerps (lib/starknet/featuredTokens.ts PINNED_FEATURED) pinned in a
 *  labelled "Featured" group above the organic list, with no rank; each ALSO keeps its honest place in the organic
 *  ranking when it is in `rows` (no fake rank, nothing removed). Pinned rows come from `rows`, else the full board `all`
 *  (a filter or a cut left them out). `max` caps the pinned rows. */
export const PINNED_MAX = PINNED_FEATURED.length;
export function trendingSplit(rows: readonly BoardRow[], _nowMs = Date.now(), max = PINNED_MAX, all?: readonly BoardRow[]): { pinned: BoardRow[]; organic: BoardRow[] } {
  void _nowMs;
  const pinned: BoardRow[] = [];
  for (const t of PINNED_FEATURED) {
    const r = rows.find((x) => same(x.token, t)) ?? all?.find((x) => same(x.token, t));
    if (r && !pinned.some((p) => same(p.token, r.token))) pinned.push(r);
  }
  const organic = rows.filter((r) => r.lpLock !== "not-effective");
  const out = pinned.slice(0, Math.max(0, max));
  // Owner 2026-12-06 (kept): no Qubyt token ever ranks above $STARKPAD. Pinned, it is above them all; on a read where
  // its row is missing (its list didn't answer), Qubyt rows go after every other row rather than take the top.
  const sp = out.some((r) => same(r.token, PINNED_FEATURED[0]));
  return { pinned: out, organic: sp ? organic : [...organic.filter((r) => r.source !== "qubyt"), ...organic.filter((r) => r.source === "qubyt")] };
}
export { isPinnedFeatured };
