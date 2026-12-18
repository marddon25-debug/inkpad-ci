// STARKPad's market grid (owner 2026-12-07: "coins in squares, rather than lists and columns; 3 big slots for STARKPad
// launches"): the rules behind components/starknet/MarketGrid.tsx. Three featured cards (STARKPad launches only: vetted
// first, then 24h volume), then square cards for every other token, filtered by quote / status / section and sorted.
// Numbers come from the board's polled answer (lib/starknet/boardRows.ts rows + the other pads' price histories) and
// the curve board; nothing is estimated. Unknown is null ("-"): an ATH with no recorded history is null, never a guess.
// Pure (no React, no fetch): scripts/starknet-market-grid.test.mjs.
import type { BoardRow } from "./boardRows";
import { boardTrendInput, trendingScore } from "./trendingScore";
import { STARKPAD_SUPPLY_TOKENS } from "./holder";
import { hideImpersonators } from "./tokenSearch";

type Pt = readonly [number, number];
export type MarketStatus = "curve" | "pool";

export interface MarketItem {
  token: string; symbol: string; name: string; logo?: string; quoteSymbol: string;
  /** launched on STARKPad (direct pool or bonding curve) */
  starkpad: boolean;
  /** the board's own source ("curve" = a bonding-curve launch from the curve board) */
  source: BoardRow["source"] | "curve";
  official?: boolean; lpLock?: BoardRow["lpLock"];
  /** the token check failed (hides the vetted badges, lib/starknet/vetBadges.ts) */
  checkFailed?: boolean;
  mcapUsd: number | null; ch24h: number | null; volUsd: number | null; txns: number | null; holders: number | null;
  /** ms (0 = unknown) */ createdAt: number; /** unix sec */ lastTradeAt: number | null;
  /** the board's 1 h change and pool liquidity (Trending's inputs); absent = unknown */
  ch1h?: number | null; liqUsd?: number | null;
  status: MarketStatus;
  /** bonding-curve progress, 0-100 (curve tokens still on the curve only) */
  curvePct: number | null;
  /** last price as a share of the highest recorded price, 0-100; null = no recorded history */
  athPct: number | null;
  /** the market cap at that recorded high (mcap x high / last); null when either is unknown */
  athMcapUsd: number | null;
  vetted: boolean;
  /** STARKPad launches only: utility or meme (lib/starknet/vetting.ts launchKind); null for other pads */
  kind: "utility" | "meme" | null;
}

/** The highest recorded price vs the last one. Needs at least two positive points; anything less is unknown. */
export function recordedAth(spark: readonly Pt[] | null | undefined, mcapUsd: number | null = null): { pct: number; athMcapUsd: number | null } | null {
  if (!Array.isArray(spark) || spark.length < 2) return null;
  let peak = 0;
  for (const p of spark) if (Number.isFinite(p?.[1]) && p[1] > peak) peak = p[1];
  const last = spark[spark.length - 1]?.[1];
  if (!(peak > 0) || !(typeof last === "number" && last > 0)) return null;
  const pct = Math.min(100, (last / peak) * 100);
  const athMcapUsd = mcapUsd !== null && mcapUsd > 0 ? mcapUsd * (peak / last) : null;
  return { pct, athMcapUsd };
}

/** A felt in one spelling (any case, any leading zeros). */
export const tokenKey = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };

/** A bonding-curve launch as the curve board serves it (createdAt in unix seconds, progress 0-1). */
export interface CurveIn { token: string; name: string; symbol: string; createdAt: number; progress: number; mcapUsd: number; migrated: boolean }

export interface ItemsIn {
  rows: readonly BoardRow[];
  /** the other pads' price histories by token (full or cut: a one-point spark is unknown) */
  sparkOf?: (token: string) => readonly Pt[] | null | undefined;
  curve?: readonly CurveIn[] | null;
  /** the curve board's USD price of STRK: 0 = no price, so no curve market cap */
  curveStrkUsd?: number;
  isVetted?: (token: string) => boolean;
  /** STARKPad launches recorded or proven utility (keys from tokenKey) */
  utility?: ReadonlySet<string>;
}

/** One item per token: the board's rows, then curve launches the board doesn't already list. */
export function marketItems({ rows, sparkOf, curve, curveStrkUsd = 0, isVetted = () => false, utility = new Set() }: ItemsIn): MarketItem[] {
  const seen = new Set<string>();
  const out: MarketItem[] = [];
  for (const r of rows) {
    const k = tokenKey(r.token);
    if (seen.has(k)) continue;
    seen.add(k);
    const starkpad = r.source === "starkpad";
    const ath = starkpad ? null : recordedAth(sparkOf?.(r.token), r.mcapUsd);
    out.push({
      token: r.token, symbol: r.symbol, name: r.name, logo: r.logo, quoteSymbol: r.quoteSymbol, starkpad, source: r.source, official: r.official, lpLock: r.lpLock,
      mcapUsd: r.mcapUsd, ch24h: r.ch24h, volUsd: r.volUsd, txns: r.txns, holders: r.holders, createdAt: r.createdAt, lastTradeAt: r.lastTradeAt,
      ch1h: r.ch1h ?? null, liqUsd: r.liqUsd ?? null,
      status: "pool", curvePct: null, athPct: ath ? ath.pct : null, athMcapUsd: ath ? ath.athMcapUsd : null,
      vetted: starkpad && isVetted(r.token), kind: starkpad ? (utility.has(k) ? "utility" : "meme") : null,
    });
  }
  for (const c of curve ?? []) {
    const k = tokenKey(c.token);
    if (!c?.token || seen.has(k)) continue;
    seen.add(k);
    const progress = Number.isFinite(c.progress) ? Math.max(0, Math.min(1, c.progress)) : null;
    out.push({
      token: c.token, symbol: c.symbol, name: c.name, quoteSymbol: "STRK", starkpad: true, source: "curve",
      mcapUsd: curveStrkUsd > 0 && c.mcapUsd >= 1 ? c.mcapUsd : null, ch24h: null, volUsd: null, txns: null, holders: null,
      createdAt: c.createdAt > 0 ? c.createdAt * 1000 : 0, lastTradeAt: null,
      status: c.migrated ? "pool" : "curve", curvePct: c.migrated || progress === null ? null : progress * 100, athPct: null, athMcapUsd: null,
      vetted: isVetted(c.token), kind: utility.has(k) ? "utility" : "meme",
    });
  }
  // the curve launches too: a STARKPerps / $STARKPAD look-alike is never a card (tokenSearch.ts hideImpersonators)
  return hideImpersonators(out);
}

const num = (v: number | null) => (v === null || !Number.isFinite(v) ? -Infinity : v);

/** $STARKPAD (the platform token, owner 2026-12-07: featured slot 1, always; it was not launched on the pad). Kept
 *  here as in boardRows.ts so this file stays import-free for the tests. */
export const STARKPAD_TOKEN_ADDR = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
export const isStarkpadToken = (t: string) => tokenKey(t) === tokenKey(STARKPAD_TOKEN_ADDR);
/** The $STARKPAD card before any number has been read (every figure "-", filled by enrichItem). */
export function starkpadStub(): MarketItem {
  return {
    token: STARKPAD_TOKEN_ADDR, symbol: "STARKPAD", name: "STARKPad", quoteSymbol: "STRK", starkpad: false, source: "featured", official: true,
    mcapUsd: null, ch24h: null, volUsd: null, txns: null, holders: null, createdAt: 0, lastTradeAt: null,
    status: "pool", curvePct: null, athPct: null, athMcapUsd: null, vetted: false, kind: null,
  };
}

/** The most off-board starred tokens read at once (each is one terminal answer, asked only while the Watchlist is open). */
export const WATCH_OFFBOARD_MAX = 6;
/** Starred tokens the board does not list (another launchpad's token, a token opened by its address). The Watchlist
 *  shows them too (owner 2026-12-15: a starred token he holds was missing there): valid addresses only, the newest star
 *  first, at most `max`. */
export function watchOffBoard(items: readonly { token: string }[], watch: ReadonlySet<string>, max = WATCH_OFFBOARD_MAX): string[] {
  const on = new Set(items.map((i) => tokenKey(i.token)));
  return [...watch].filter((k) => /^0x[0-9a-f]{1,64}$/.test(k) && !on.has(k)).reverse().slice(0, Math.max(0, max));
}
/** That token's row: ticker, name and logo from its terminal answer ("-" until it lands); enrichItem fills the figures. */
export function watchStub(token: string, t: TermIn | null | undefined): MarketItem {
  const info = t && !t.partial ? t.info ?? null : null;
  return { ...starkpadStub(), token, symbol: info?.symbol || "-", name: info?.name || "-", logo: info?.logo || undefined, quoteSymbol: "", official: false };
}

/** A card with real numbers: market cap AND 24h volume known. */
export const hasData = (i: MarketItem) => i.mcapUsd !== null && i.volUsd !== null;

/** The three big slots (owner 2026-12-07, revised: "always STARKPad"): slot 1 is $STARKPAD itself (from the items, or
 *  its stub), then STARKPad launches ranked: market cap + volume known first (an all-"-" launch is never featured while
 *  one with data exists), then vetted, then 24h volume, then market cap. Never a flagged one: "Not effectively locked",
 *  or `flagged` (look-alike, failed token check). Fewer launches: fewer cards (no placeholders). */
/** Owner 2026-12-07 (revised again): "leave only STARKPAD" in Featured; upcoming vetted/SAFU projects live in the TEK section. */
export const FEATURED_MAX = 1;
export function pickFeatured(items: readonly MarketItem[], o: { max?: number; flagged?: (i: MarketItem) => boolean; starkpad?: MarketItem | null } = {}): MarketItem[] {
  const max = Math.max(0, o.max ?? FEATURED_MAX);
  if (!max) return [];
  const first = items.find((i) => isStarkpadToken(i.token)) ?? o.starkpad ?? starkpadStub();
  const rest = items
    .filter((i) => i.starkpad && !isStarkpadToken(i.token) && i.lpLock !== "not-effective" && !o.flagged?.(i))
    .map((i, n) => ({ i, n }))
    .sort((a, b) => Number(hasData(b.i)) - Number(hasData(a.i)) || Number(b.i.vetted) - Number(a.i.vetted) || num(b.i.volUsd) - num(a.i.volUsd) || num(b.i.mcapUsd) - num(a.i.mcapUsd) || a.n - b.n)
    .map((x) => x.i);
  return [first, ...rest].slice(0, max);
}

/** The launches worth a terminal read before the final pick (the board leaves 24h change, holders and ATH unknown for
 *  STARKPad's own launches): $STARKPAD plus the first `n` candidates by the featured order. */
export function featuredCandidates(items: readonly MarketItem[], n = 5, flagged?: (i: MarketItem) => boolean): string[] {
  return pickFeatured(items, { max: n + 1, flagged }).map((i) => i.token);
}

/** The terminal answer's figures a card uses (/api/terminal/<token>?chain=starknet; lib/server/terminal.ts). */
export interface TermIn {
  info?: { name?: string; symbol?: string; logo?: string } | null;
  stats?: { mcapUsd?: number; change?: { h24?: number }; vol?: { h24?: number }; buys?: { h24?: number }; sells?: { h24?: number } } | null;
  holders?: { status?: string; count?: number } | null;
  trades?: readonly { time: number; priceUsd: number }[] | null;
  partial?: boolean;
}
const fin = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Fills what the board left unknown from the token's terminal answer; a known board figure is kept. ATH: the highest
 *  price in the recorded trade tape vs its last trade (unknown with fewer than two priced trades). */
export function enrichItem(i: MarketItem, t: TermIn | null | undefined): MarketItem {
  if (!t || t.partial) return i;
  const st = t.stats ?? null;
  const mcap = i.mcapUsd ?? (st && (fin(st.mcapUsd) ?? 0) >= 1 ? fin(st.mcapUsd) : null);
  const vol = i.volUsd ?? (st ? fin(st.vol?.h24) : null);
  const ch = i.ch24h ?? (st ? fin(st.change?.h24) : null);
  const txns = i.txns ?? (st && fin(st.buys?.h24) !== null && fin(st.sells?.h24) !== null ? (st.buys!.h24 as number) + (st.sells!.h24 as number) : null);
  const holders = i.holders ?? (t.holders?.status === "ok" ? fin(t.holders.count) : null);
  let athPct = i.athPct, athMcapUsd = i.athMcapUsd;
  if (athPct === null && Array.isArray(t.trades)) {
    const a = recordedAth(t.trades.filter((x) => (fin(x?.priceUsd) ?? 0) > 0).map((x) => [x.time, x.priceUsd] as const), mcap);
    if (a) { athPct = a.pct; athMcapUsd = a.athMcapUsd; }
  }
  return {
    ...i, mcapUsd: mcap, volUsd: vol, ch24h: ch, txns, holders, athPct, athMcapUsd,
    logo: i.logo || t.info?.logo || undefined,
    ...(isStarkpadToken(i.token) && t.info?.symbol ? { symbol: i.symbol || t.info.symbol, name: i.name || t.info.name || i.name } : {}),
  };
}

/** The slim Trending strip over the grid: the top `n` by the grid's trending sort (activity only, no paid boosts),
 *  never a "Not effectively locked" launch or a flagged one. */
export const TRENDING_TOP = 10;
export function trendingTop(items: readonly MarketItem[], n = TRENDING_TOP, flagged?: (i: MarketItem) => boolean, nowMs = Date.now()): MarketItem[] {
  return gridView(items.filter((i) => i.lpLock !== "not-effective" && !flagged?.(i)), { sort: "trending" }, nowMs).slice(0, Math.max(0, n));
}

/** TEK & vetted launches, gated exactly as TekSoonPanel: the list exists only in a signed, holder-checked answer from
 *  /api/starknet/tek (the server decides; the public answer is a teaser with counts and the bar). Unlocked = that
 *  answer carried `full`. */
export interface TekAnswerLike { access?: string; full?: { vetted: readonly unknown[]; soon: readonly unknown[] } | null }
/** TEK listings' liquidity pair (owner 2026-12-07). A fact about routing only: no price or return promise. */
export const TEK_PAIR_NOTE = "TEK listings launch with a $STARKPAD liquidity pair: every TEK trade routes through $STARKPAD.";
/** The same fact in one short line, for the fixed-height TEK slot on Discover (TEK_PAIR_NOTE is its tooltip). */
export const TEK_PAIR_SHORT = "TEK listings launch paired with $STARKPAD.";
export const TEK_PAIR_CHIP = "Paired with $STARKPAD";
export const tekUnlocked = (a: TekAnswerLike | null | undefined): boolean => !!a?.full;
/** The whitelist callout (owner 2026-12-10: "a highlight on the 0.25% of supply to get the whitelist"): "Hold 0.25% of
 *  the $STARKPAD supply (2,500,000) to get the TEK whitelist". Both numbers come from the live teaser (minBps and its
 *  thresholdTokens, taken together or not at all); without a usable teaser the bar is the default 50 bps of the
 *  1,000,000,000 supply, rounded up (the label never understates the bar). */
export interface TekWhitelist { bps: number; pct: string; tokens: string; text: string }
export function tekWhitelist(t: { minBps?: unknown; thresholdTokens?: unknown } | null | undefined): TekWhitelist {
  const m = t?.minBps;
  const live = typeof m === "number" && Number.isInteger(m) && m >= 1 && m <= 10_000;
  const bps = live ? m : 50; // = TEK_MIN_BPS_DEFAULT (lib/starknet/tek.ts; owner 2026-12-14: 0.5%)
  const given = live && typeof t?.thresholdTokens === "string" && /^\d{1,3}(,\d{3})*$/.test(t.thresholdTokens) ? t.thresholdTokens : null;
  const tokens = given ?? ((BigInt(STARKPAD_SUPPLY_TOKENS) * BigInt(bps) + 9_999n) / 10_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const pct = `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : bps % 10 === 0 ? 1 : 2)}%`;
  return { bps, pct, tokens, text: `Hold ${pct} of the $STARKPAD supply (${tokens}) to get the TEK whitelist` };
}

export type MarketSort = "trending" | "new" | "mcap" | "vol" | "ch24h";
export type MarketStatusFilter = "all" | "curve" | "pool" | "vetted";
export type MarketSection = "all" | "utility" | "memes" | "starkpad" | "watchlist";
export const MARKET_SORTS: { k: MarketSort; label: string }[] = [
  { k: "trending", label: "Trending" }, { k: "new", label: "Newest" }, { k: "mcap", label: "Market cap" }, { k: "vol", label: "Volume 24h" }, { k: "ch24h", label: "24h change" },
];
export const MARKET_STATUSES: { k: MarketStatusFilter; label: string }[] = [
  { k: "all", label: "All" }, { k: "curve", label: "Bonding curve" }, { k: "pool", label: "Graduated / pool" }, { k: "vetted", label: "Vetted" },
];

export interface GridOpts {
  q?: string; quote?: string; status?: MarketStatusFilter; section?: MarketSection; sort?: MarketSort;
  /** tokens shown elsewhere (the featured cards): left out of the grid */
  exclude?: ReadonlySet<string>;
  /** the visitor's starred tokens (keys from tokenKey) */
  watch?: ReadonlySet<string>;
  /** Trending's penalty for look-alike / failed-check tokens (lib/starknet/trendingScore.ts gates) */
  flagged?: (i: MarketItem) => boolean;
  /** tokens always shown first, in this order, when the visitor has not searched (owner 2026-12-12: "they both need to
   *  be in the top .. starkperps and starkpad"); only reorders tokens the filters already kept */
  pinTop?: readonly string[];
}

/** The official tokens pinned on top of the main grid (owner 2026-12-12). */
export const STARKPERPS_TOKEN_ADDR = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd";
export const GRID_PIN_TOP: readonly string[] = [STARKPERPS_TOKEN_ADDR, "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"];

/** Utility = STARKPad launches that are vetted or utility-kind (vetting.ts splitTableRows' rule); Memes = the rest. */
export const isUtility = (i: MarketItem) => i.starkpad && (i.vetted || i.kind === "utility");

/** Filter + sort. Unknown values sort last whichever way; ties keep the given order. Trending: lib/starknet/trendingScore.ts
 *  (organic on-chain activity, no paid boosts, no featured boost: the pinned "Featured" block is separate), a token too
 *  thinly read to score and a "Not effectively locked" launch last. */
export function gridView(items: readonly MarketItem[], o: GridOpts = {}, nowMs = Date.now()): MarketItem[] {
  const term = (o.q ?? "").trim().toLowerCase().replace(/^\$/, "");
  const hex = term.startsWith("0x") && term.length > 5 ? term.replace(/^0x0*/, "0x") : "";
  const quote = o.quote && o.quote !== "all" ? o.quote.toUpperCase() : "";
  const out = items.filter((i) => {
    if (o.exclude?.has(tokenKey(i.token))) return false;
    if (quote && (i.quoteSymbol || "").toUpperCase() !== quote) return false;
    if (o.status === "curve" && i.status !== "curve") return false;
    if (o.status === "pool" && i.status !== "pool") return false;
    if (o.status === "vetted" && !i.vetted) return false;
    if (o.section === "utility" && !isUtility(i)) return false;
    if (o.section === "memes" && isUtility(i)) return false;
    if (o.section === "starkpad" && !i.starkpad) return false;
    if (o.section === "watchlist" && !o.watch?.has(tokenKey(i.token))) return false;
    if (term && !(i.symbol.toLowerCase().includes(term) || i.name.toLowerCase().includes(term) || (hex && tokenKey(i.token).includes(hex)))) return false;
    return true;
  });
  const now = Math.floor(nowMs / 1000);
  const sort = o.sort ?? "trending";
  const val = (i: MarketItem): number | null => {
    switch (sort) {
      case "trending": return i.lpLock === "not-effective" ? null : trendingScore(boardTrendInput(i, { redFlag: !!i.checkFailed || !!o.flagged?.(i) }), now).score;
      case "new": return i.createdAt > 0 ? i.createdAt : null;
      case "mcap": return i.mcapUsd;
      case "vol": return i.volUsd;
      case "ch24h": return i.ch24h;
    }
  };
  const sorted = out
    .map((i, n) => ({ i, n, v: val(i) }))
    .sort((a, b) => (a.v === null ? (b.v === null ? a.n - b.n : 1) : b.v === null ? -1 : b.v - a.v || a.n - b.n))
    .map((x) => x.i);
  if (term || !o.pinTop?.length) return sorted;
  const pins = o.pinTop.map(tokenKey);
  const top = pins.map((k) => sorted.find((i) => tokenKey(i.token) === k)).filter((i): i is MarketItem => !!i);
  return [...top, ...sorted.filter((i) => !pins.includes(tokenKey(i.token)))];
}

/** The quote chips: All, then each quote asset in the data, most tokens first (STRK, ETH, USDC...). */
export function quoteChips(items: readonly MarketItem[]): string[] {
  const n = new Map<string, number>();
  for (const i of items) { const q = (i.quoteSymbol || "").toUpperCase(); if (q) n.set(q, (n.get(q) ?? 0) + 1); }
  return ["all", ...[...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k)];
}

/** The bar a card shows: curve progress on the curve, else % of the recorded ATH; unknown = null (an empty bar, "-"). */
export function cardBar(i: MarketItem): { kind: "curve" | "ath"; pct: number | null; label: string } {
  if (i.status === "curve") return { kind: "curve", pct: i.curvePct, label: i.curvePct === null ? "-" : `${i.curvePct.toFixed(i.curvePct < 10 ? 1 : 0)}% to graduation` };
  return { kind: "ath", pct: i.athPct, label: i.athPct === null ? "-" : `${i.athPct.toFixed(i.athPct < 10 ? 1 : 0)}% of ATH` };
}

/** Cards per page; "Show more" adds another page. */
export const GRID_PAGE = 60;

// ── landed-trade flashes (owner 2026-12-07: "when buys land, it needs to be flashy") ────────────────────────────────
/** What a card is compared on between two polls. */
export interface FlashSnap { vol: number | null; txns: number | null; last: number | null; mcap: number | null }
export type FlashKind = "buy" | "big" | "sell";
export const BIG_BUY_USD = 500;
export const FLASH_MAX = 6;
export const FLASH_MS: Record<FlashKind, number> = { buy: 1_000, big: 3_000, sell: 1_000 };
export const flashSnap = (i: MarketItem): FlashSnap => ({ vol: i.volUsd, txns: i.txns, last: i.lastTradeAt, mcap: i.mcapUsd });
const up = (a: number | null, b: number | null) => a !== null && b !== null && b > a;

/**
 * The cards to flash after a poll: only tokens seen on an EARLIER poll (`prev` null = the first render: nothing), whose
 * landed activity rose (24h volume, trade count or last trade time) or whose price (market cap) went up. A price that
 * fell is a sell (a subtle red edge); a buy needs the price to RISE, and one whose 24h volume grew by BIG_BUY_USD or more
 * is "big". New activity with the market cap unknown or unchanged flashes nothing: a $700 sell whose lower market cap
 * the live tick had already laid over the card read as a big buy (review 2026-12-10).
 * At most `max` at once: big buys first, then buys, then sells, larger volume moves first.
 */
export function flashDiff(prev: ReadonlyMap<string, FlashSnap> | null, items: readonly MarketItem[], max = FLASH_MAX): Map<string, FlashKind> {
  const out = new Map<string, FlashKind>();
  if (!prev) return out;
  const hits: { k: string; kind: FlashKind; dv: number; n: number }[] = [];
  items.forEach((i, n) => {
    const k = tokenKey(i.token);
    const a = prev.get(k);
    if (!a) return;
    const b = flashSnap(i);
    const active = up(a.vol, b.vol) || up(a.txns, b.txns) || up(a.last, b.last);
    const priceUp = up(a.mcap, b.mcap);
    const priceDown = up(b.mcap, a.mcap);
    if (!active && !priceUp) return;
    const dv = a.vol !== null && b.vol !== null ? b.vol - a.vol : 0;
    const kind: FlashKind | null = priceDown ? "sell" : !priceUp ? null : dv >= BIG_BUY_USD ? "big" : "buy";
    if (!kind) return;
    hits.push({ k, kind, dv, n });
  });
  const rank: Record<FlashKind, number> = { big: 0, buy: 1, sell: 2 };
  hits.sort((x, y) => rank[x.kind] - rank[y.kind] || y.dv - x.dv || x.n - y.n);
  for (const h of hits.slice(0, Math.max(0, max))) out.set(h.k, h.kind);
  return out;
}

/** The big-buy chip from the stream's own trade while one shows (`trade` = useSnTradeFlash's "buy-0" / "sell-1" / "",
 *  `buyUsd` = useSnBuyAmount's USD value of that buy): a sell never shows it, a buy of BIG_BUY_USD or more always does;
 *  with no stream trade the poll's call (`polled`) stands. */
export function bigOf(polled: FlashKind | undefined, trade: string, buyUsd: number): FlashKind | undefined {
  if (trade.startsWith("sell")) return undefined;
  if (trade.startsWith("buy") && buyUsd >= BIG_BUY_USD) return "big";
  return polled;
}

/** A list held in place while the pointer is over it: the previous order with each row's fresh data, a row the poll
 *  dropped kept where it was, new tokens after. No previous order = `next` as is. */
export function holdOrder<T extends { token: string }>(prev: readonly T[] | null | undefined, next: T[]): T[] {
  if (!prev || !prev.length) return next;
  const fresh = new Map(next.map((x) => [tokenKey(x.token), x] as const));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const p of prev) { const k = tokenKey(p.token); if (seen.has(k)) continue; seen.add(k); out.push(fresh.get(k) ?? p); }
  for (const x of next) { const k = tokenKey(x.token); if (!seen.has(k)) { seen.add(k); out.push(x); } }
  return out;
}
