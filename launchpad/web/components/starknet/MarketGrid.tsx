"use client";
// STARKPad's markets as a card grid (owner 2026-12-07; the Trending strip is the site-wide StarkpadTrendingBar), three big featured cards
// ($STARKPAD always first, then STARKPad launches with real numbers: lib/starknet/marketGrid.ts pickFeatured, filled from
// each token's terminal answer), TEK & vetted launches (holder-gated), a toolbar (search, quote chips, status, sort,
// grid / list), then roomy cards for every other token (5 a row at 1440, 6 at 1920, 7 at 2560, 2 on tablets, 1 on a phone), 60 at a
// time. A landed buy flashes its card (green glow + short shake; a big buy pulses with a chip; a sell a red edge).
// List view is the full table (TerminalBoard).
// Calm pass (owner 2026-12-08 "look better and easy on eyes, especially where STARKPad is featured"): neutral card
// surfaces (the coral is kept for Buy, the bar and the active section), a recorded price line on every card and row
// (components/starknet/SparkArea.tsx), a thin ATH bar, and the filters in two rows instead of four.
// Rules in lib/starknet/marketGrid.ts. Numbers come from landed trades only; unknown reads "-" (an ATH with no recorded
// history included: an empty bar, never a guess).
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { useWatchlist } from "@/lib/client/watchlist";
import { withBase } from "@/lib/basePath";
import { prefetch, usePoll } from "@/lib/client/poll";
import { fmtCompact, fmtUsdCompact, shortAddr } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import { boardRows } from "@/lib/starknet/boardRows";
import { launchKind, vetLookup } from "@/lib/starknet/vetting";
import { GRID_PIN_TOP, bigOf, cardBar, enrichItem, featuredCandidates, gridView, GRID_PAGE, holdOrder, isStarkpadToken, marketItems, MARKET_SORTS, MARKET_STATUSES, pickFeatured, quoteChips, starkpadStub, tokenKey, watchOffBoard, watchStub, type CurveIn, type FlashKind, type MarketItem, type MarketSection, type MarketSort, type MarketStatusFilter, type TermIn } from "@/lib/starknet/marketGrid";
import { lookalikeOf } from "@/lib/starknet/lookalike";
import { FEATURED_CARD, FEATURED_EXTRA, FEATURED_TAG, featuredExtras, type FeaturedPick } from "@/lib/starknet/featuredTokens";
import { applyTicks, liveKey } from "@/lib/starknet/liveApply";
import { useSnBuyAmount, useSnLivePrices, useSnTradeFlash } from "@/lib/client/snLivePrices";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Skeleton } from "@/components/ui";
import { Bolt, Cap, Coins, Flame, Gamepad, Layers, Lock, Rocket, ShieldCheck, Sparkles, Star, Trending, Wrench, ArrowUpDown } from "@/components/icons";
import { SpSelect, type SpOption } from "@/components/SpSelect";
import { quoteLogos, type ListTok } from "@/lib/starknet/quoteLogos";
import { StarkpadBadge } from "./StarkpadBadge";
import { LookalikePill } from "./LookalikePill";
import { LockPill } from "./LockPill";
import { EcosystemPill } from "./EcosystemPill";
import { PinnedFeatured, TrendingHow } from "./PinnedFeatured";
import { TRENDING_HOW } from "@/lib/starknet/trendingScore";
import { VetBadges } from "./VetBadges";
import { vetFlagsOf } from "@/lib/starknet/vetBadges";
// Loaded when shown (2026-12-08 load pass): the list view's table and the "TEK & Soon" section's panel are not in
// Discover's first load (the grid is the default view).
const TerminalBoard = dynamic(() => import("./TerminalBoard").then((m) => m.TerminalBoard), { ssr: false, loading: () => <Skeleton className="h-[480px] w-full rounded-2xl" /> });
const TekSoonPanel = dynamic(() => import("./TekSoonPanel").then((m) => m.TekSoonPanel), { ssr: false, loading: () => <Skeleton className="h-[320px] w-full rounded-2xl" /> });
// The grid's own search box shows only where the page has no search bar (never on Discover): loaded when shown.
const TokenSearch = dynamic(() => import("./TokenSearch").then((m) => m.TokenSearch), { ssr: false, loading: () => <Skeleton className="h-11 w-full rounded-xl sm:max-w-sm sm:flex-1" /> });
// The block beside the featured card (one launches list: STARKPad's and Qubyt's): after the grid, from the board already polled.
const FeaturedSide = dynamic(() => import("./FeaturedSide").then((m) => m.FeaturedSide), { ssr: false, loading: () => <Skeleton className="h-[320px] rounded-2xl md:h-[392px] lg:h-auto lg:min-h-[392px]" /> });
import { TekVettedSection } from "./TekVettedSection";
import { FeaturedCard } from "./FeaturedCard";
import { MarketList } from "./MarketList";
import { LiveSwapsStrip } from "./LiveSwapsStrip";
import { graduatingOrder, listPage, LIST_PAGE, MARKET_PRESETS, presetOf } from "@/lib/starknet/marketList";
import { useFlashes } from "./marketHooks";
import { SP_GRID_GAP, SP_SECTIONS, SP_TITLE, SP_TOOLBAR } from "./spScale";
import { ageOf } from "@/lib/starknet/age";
import { SparkArea } from "./SparkArea";
import { sparkTone, type SparkPt } from "@/lib/starknet/sparkPath";
import type { BoardData } from "./LaunchBoard";
// Discover under 768 px: one compact row per token (owner 2026-12-12, phone-first); tablets and desktop keep the grid.
import { PhoneBoard } from "./PhoneBoard";
import { usePhone } from "./usePhone";

const VIEW_KEY = "starkpad.markets-view.v1";
/** the market view's layout: cards (the default, owner 2026-12-08 "make the grid as default") or dense rows. v2: the
 *  earlier key remembered the old rows default for everyone who never chose, so the new default starts clean. */
const LAYOUT_KEY = "starkpad.markets-layout.v2";
const href = (token: string) => `/terminal/${token}?chain=starknet`;
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
// one icon family (components/icons.tsx), 14 px in tabs and dropdowns (owner 2026-12-07: modern pop-ups, icons / logos)
const SECTIONS: { k: MarketSection | "tek"; label: string; icon: React.ReactNode }[] = [
  { k: "all", label: "All", icon: <Layers size={14} /> }, { k: "utility", label: "Utility", icon: <Wrench size={14} /> }, { k: "memes", label: "Memes", icon: <Gamepad size={14} /> },
  { k: "starkpad", label: "STARKPad launches", icon: <Rocket size={14} /> }, { k: "watchlist", label: "Watchlist", icon: <Star size={14} /> }, { k: "tek", label: "STARKs Ecosystem", icon: <Lock size={14} /> },
];
const STATUS_ICON: Record<MarketStatusFilter, React.ReactNode> = { all: <Layers size={14} />, curve: <Trending size={14} />, pool: <Cap size={14} />, vetted: <ShieldCheck size={14} /> };
const SORT_ICON: Record<MarketSort, React.ReactNode> = { trending: <Flame size={14} />, new: <Sparkles size={14} />, mcap: <Coins size={14} />, vol: <Bolt size={14} />, ch24h: <ArrowUpDown size={14} /> };
const STATUS_OPTS: SpOption<MarketStatusFilter>[] = MARKET_STATUSES.map((s) => ({ v: s.k, label: s.label, icon: STATUS_ICON[s.k] }));
const SORT_OPTS: SpOption<MarketSort>[] = MARKET_SORTS.map((s) => ({ v: s.k, label: s.label, icon: SORT_ICON[s.k] }));
/** the same Starknet token list the "Pay with" picker and the swap box read (one shared, persisted poll) */
const TOKEN_LIST_URL = "/api/starknet/route?starknet=1";

/** A promoted token's card before any number has been read (every figure "-", filled by enrichItem). */
const extraStub = (p: FeaturedPick): MarketItem => ({ ...starkpadStub(), token: p.token, symbol: p.symbol, name: p.name, quoteSymbol: p.quoteSymbol, official: false });

const warmed = new Set<string>();
function warm(token: string) {
  if (warmed.has(token)) return;
  warmed.add(token);
  prefetch(withBase(`/api/terminal/${token}?chain=starknet`), { persist: true });
  prefetch(withBase(`/api/starknet/chart?token=${token}&tf=15m`));
}

/** Full price histories for shown cards the board cut to one point (lib/starknet/boardSlim.ts), 60 per request. */
const sparkStore = new Map<string, [number, number][]>();
function useFullSparks(tokens: string[]) {
  const [, setGot] = useState(0);
  const ask = tokens.filter((t) => !sparkStore.has(tokenKey(t))).slice(0, 60).join(",");
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    fetch(withBase(`/api/starknet/launches?sparks=${ask}`)).then((r) => (r.ok ? r.json() : null)).then((j: { sparks?: Record<string, [number, number][]> } | null) => {
      for (const t of ask.split(",")) if (!sparkStore.has(tokenKey(t))) sparkStore.set(tokenKey(t), []); // asked once (unknown stays "-")
      for (const [k, v] of Object.entries(j?.sparks ?? {})) if (Array.isArray(v)) sparkStore.set(tokenKey(k), v);
      if (alive) setGot((n) => n + 1);
    }).catch(() => { /* the bar stays "-" */ });
    return () => { alive = false; };
  }, [ask]);
}


/** Each featured candidate's terminal answer (24h change, holders, the trade tape for the ATH), re-read every 60 s:
 *  at most 6 tokens. A 404 (not a token) marks the token check failed: never featured. */
const TERM_EVERY = 60_000;
function useTermAnswers(tokens: string[]) {
  const [got, setGot] = useState<Map<string, TermIn | "failed">>(() => new Map());
  const ask = tokens.slice(0, 6).join(",");
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    const ctl = new AbortController();
    const read = () => Promise.all(ask.split(",").map((t) =>
      fetch(withBase(`/api/terminal/${t}?chain=starknet`), { signal: ctl.signal })
        .then(async (r) => [t, r.status === 404 ? "failed" : r.ok ? ((await r.json()) as TermIn) : null] as const)
        .catch(() => [t, null] as const),
    )).then((res) => {
      if (!alive) return;
      setGot((m) => { const n = new Map(m); for (const [t, v] of res) if (v) n.set(tokenKey(t), v); return n; });
    });
    // a hidden tab reads nothing (it kept a 45 KB answer per token coming every minute); back in view, it reads
    // again once the last answer is a minute old
    let last = 0;
    const tick = () => { if (typeof document !== "undefined" && document.hidden) return; last = Date.now(); void read(); };
    const onVis = () => { if (!document.hidden && Date.now() - last >= TERM_EVERY) tick(); };
    tick();
    const id = setInterval(tick, TERM_EVERY);
    document.addEventListener("visibilitychange", onVis);
    return () => { alive = false; ctl.abort(); clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, [ask]);
  return got;
}

export function MarketGrid({ data, error = false, preview, onSeeAll, q: qExt }: { data: BoardData | null; error?: boolean; /** the Launch tab: featured + this many cards, no toolbar */ preview?: number; onSeeAll?: () => void; /** the page's one search (STARKPad's top bar): set = no search box here, the grid filters live */ q?: string }) {
  const [view, setView] = useState<"grid" | "list">("grid");
  const [qOwn, setQ] = useState("");
  const q = qExt ?? qOwn;
  const [quote, setQuote] = useState("all");
  const [status, setStatus] = useState<MarketStatusFilter>("all");
  const [sort, setSort] = useState<MarketSort>("trending");
  const [section, setSection] = useState<MarketSection | "tek">("all");
  const [shown, setShown] = useState(GRID_PAGE);
  const { watch, toggle } = useWatchlist();
  // phone layout (components/starknet/PhoneBoard.tsx): null until the browser answers (both mounted, CSS shows one)
  const phone = usePhone();
  const phoneOn = phone === true && preview === undefined;
  const [phoneVis, setPhoneVis] = useState("");
  useEffect(() => { try { if (localStorage.getItem(VIEW_KEY) === "list") setView("list"); } catch { /* */ } }, []);
  const pickView = (v: "grid" | "list") => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* */ } };
  // Cards are the default layout of the market view (owner 2026-12-08); dense rows stay one tap away and are remembered.
  const [dense, setDense] = useState(false);
  const [pg, setPg] = useState(0);
  useEffect(() => { try { if (localStorage.getItem(LAYOUT_KEY) === "rows") setDense(true); } catch { /* */ } }, []);
  const pickLayout = (rows: boolean) => { pickView("grid"); setDense(rows); try { localStorage.setItem(LAYOUT_KEY, rows ? "rows" : "cards"); } catch { /* */ } };
  const rowsOn = dense && preview === undefined;
  useEffect(() => { setShown(GRID_PAGE); setPg(0); }, [q, quote, status, sort, section]);

  // Bonding-curve launches (STARKPad's older curve pad): their progress bar and the Bonding status
  const curveQ = usePoll<{ live: boolean; strkUsd: number; launches: CurveIn[] }>(withBase("/api/starknet/curve?board=1"), { every: 120_000, persist: true });
  const rows = useMemo(() => (data ? boardRows(data.external ?? [], data.launches, data.featured ?? [], data.stats?.strkUsd ?? 0, undefined, data.older ?? []) : null), [data]);
  const sparks = useMemo(() => new Map((data?.external ?? []).map((t) => [tokenKey(t.token), t.spark] as const)), [data]);
  const isVet = useMemo(() => vetLookup(data?.vetted), [data]);
  const utility = useMemo(() => new Set((data?.launches ?? []).filter((l) => launchKind(l) === "utility").map((l) => tokenKey(l.token))), [data]);
  const curve = curveQ.data?.live ? curveQ.data.launches : null;
  const [sparkTick, setSparkTick] = useState(0);
  const items = useMemo(() => (rows ? marketItems({
    rows, curve, curveStrkUsd: curveQ.data?.strkUsd ?? 0, isVetted: (t) => !!isVet(t), utility,
    sparkOf: (t) => { const k = tokenKey(t); const s = sparks.get(k); return s && s.length > 1 ? s : sparkStore.get(k) ?? s; },
  }) : null), [rows, curve, curveQ.data?.strkUsd, isVet, utility, sparks, sparkTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // flags that keep a token out of the featured slots and the Trending strip: look-alike, failed token check
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const flagged = useMemo(() => (i: MarketItem) => !isStarkpadToken(i.token) && (!!lookalikeOf({ token: i.token, symbol: i.symbol, name: i.name, official: i.official }) || failed.has(tokenKey(i.token))), [failed]);
  // $STARKPAD, then the promoted tokens (lib/starknet/featuredTokens.ts): each read from its terminal answer like $STARKPAD
  const candidates = useMemo(() => (items ? [...featuredCandidates(items, 0, flagged), ...FEATURED_EXTRA.map((p) => p.token)] : []), [items, flagged]);
  const term = useTermAnswers(candidates);
  useEffect(() => {
    const f = [...term.entries()].filter(([, v]) => v === "failed").map(([k]) => k);
    if (f.some((k) => !failed.has(k))) setFailed(new Set([...failed, ...f]));
  }, [term, failed]);
  const enrich = useMemo(() => (i: MarketItem) => { const t = term.get(tokenKey(i.token)); return t && t !== "failed" ? enrichItem(i, t) : i; }, [term]);
  // starred tokens the board does not list (another pad's token): read from their own terminal answer, only while the
  // Watchlist is open, and shown only there (lib/starknet/marketGrid.ts watchOffBoard)
  const watchOff = useMemo(() => (items && section === "watchlist" ? watchOffBoard(items, watch) : []), [items, watch, section]);
  const watchTerm = useTermAnswers(watchOff);
  const enriched = useMemo(() => {
    if (!items) return null;
    const base = items.map(enrich);
    if (!watchOff.length) return base;
    return [...base, ...watchOff.map((t) => { const a = watchTerm.get(tokenKey(t)); const ok = a && a !== "failed" ? a : null; return enrichItem(watchStub(t, ok), ok); })];
  }, [items, enrich, watchOff, watchTerm]);
  const featured = useMemo(() => (enriched ? pickFeatured(enriched, { flagged, starkpad: enrich(starkpadStub()) }) : []), [enriched, flagged, enrich]);
  // the promoted tokens' cards (a promotion, labelled "Featured"; never a rank): the board's item, else every figure "-"
  const extras = useMemo(() => (enriched ? featuredExtras(enriched, (p) => enrich(extraStub(p))).filter((i) => !featured.some((f) => tokenKey(f.token) === tokenKey(i.token))) : []), [enriched, enrich, featured]);
  // owner 2026-12-12: no token is taken out of the ranked list for being featured; it keeps its honest place there
  // (the pinned "Featured" block above the list is the promotion, never a rank)
  const list0 = useMemo(() => (enriched ? gridView(enriched, { q, quote, status, sort, section: section === "tek" ? "all" : section, watch, flagged, pinTop: GRID_PIN_TOP }) : null), [enriched, q, quote, status, sort, section, watch, flagged]);
  const preset = presetOf(status, sort);
  // "Graduating": the curve tokens closest to graduation first (lib/starknet/marketList.ts)
  // The order holds while the pointer is over the cards (every poll re-sorted them under it): fresh numbers in place,
  // new tokens after; it re-sorts when the pointer leaves or a filter changes.
  const [hover, setHover] = useState(false);
  const held = useRef<{ key: string; list: MarketItem[] } | null>(null);
  const fkey = `${q}|${quote}|${status}|${sort}|${section}|${watch.size}`;
  const list = useMemo(() => {
    const fresh = list0 && preset === "graduating" ? graduatingOrder(list0) : list0;
    if (!fresh) return fresh;
    const out = hover && held.current && held.current.key === fkey ? holdOrder(held.current.list, fresh) : fresh;
    held.current = { key: fkey, list: out };
    return out;
  }, [list0, preset, hover, fkey]);
  const pager = listPage(list?.length ?? 0, pg);
  const chips = useMemo(() => (items ? quoteChips(items) : ["all"]), [items]);
  // the tickers the live swaps strip names (the stream's own token spelling)
  const symbols = useMemo(() => new Map((items ?? []).map((i) => [liveKey(i.token), i.symbol] as const)), [items]);
  const symbolOf = useMemo(() => (t: string) => symbols.get(liveKey(t)) || undefined, [symbols]);
  const tokList = usePoll<{ tokens: ListTok[] }>(withBase(TOKEN_LIST_URL), { every: 1_800_000, persist: true });
  const chipLogos = useMemo(() => quoteLogos(tokList.data?.tokens, chips), [tokList.data, chips]);
  const page0 = useMemo(() => (list ? (rowsOn ? list.slice(pager.page * LIST_PAGE, (pager.page + 1) * LIST_PAGE) : list.slice(0, preview ?? shown)) : null), [list, preview, shown, rowsOn, pager.page]);
  // Live prices (owner 2026-12-07 "prices needs to be updated in real time"): the shown cards' landed market cap and
  // 24 h change pushed within ~1-3 s of a trade (lib/client/snLivePrices.ts, one stream per tab); the order stays the
  // poll's, so cards never jump under the pointer. A pushed rise / fall flashes the card green / red (useFlashes).
  const liveTokens = useMemo(() => [...featured, ...extras, ...(phoneOn ? phoneVis.split(",").filter(Boolean).map((token) => ({ token })) : page0 ?? [])].map((i) => i.token), [featured, extras, page0, phoneOn, phoneVis]);
  const live = useSnLivePrices(liveTokens);
  const enrichedLive = useMemo(() => applyTicks(enriched, live), [enriched, live]);
  const flashes = useFlashes(enrichedLive);
  const featuredShown = useMemo(() => applyTicks(featured, live) ?? featured, [featured, live]);
  const extrasShown = useMemo(() => applyTicks(extras, live) ?? extras, [extras, live]);
  const page = useMemo(() => applyTicks(page0, live), [page0, live]);
  // cut sparks of the shown cards: fetched, then the bars re-read
  const phoneItems = useMemo(() => { const by = new Map((enriched ?? []).map((i) => [tokenKey(i.token), i] as const)); return phoneVis.split(",").map((t) => by.get(tokenKey(t))).filter((i): i is MarketItem => !!i); }, [enriched, phoneVis]);
  const cut = useMemo(() => (phoneOn ? phoneItems : page ?? []).filter((i) => !i.starkpad && (sparks.get(tokenKey(i.token))?.length ?? 0) < 2).map((i) => i.token), [page, sparks, phoneOn, phoneItems]);
  useFullSparks(cut);
  const got = cut.filter((t) => sparkStore.has(tokenKey(t))).length;
  useEffect(() => { if (got) setSparkTick((n) => n + 1); }, [got]);

  // the price line a card draws: the board's recorded history, else the one fetched for a card the board cut
  const sparkFor = (t: string): readonly SparkPt[] | undefined => { const k = tokenKey(t); const s = sparks.get(k); return s && s.length > 1 ? s : sparkStore.get(k) ?? s; };
  // the featured card's line: the landed trades of its terminal answer (already read for its numbers), else the board's
  const featuredSpark = (t: string): readonly SparkPt[] | undefined => {
    const a = term.get(tokenKey(t));
    const tape = a && a !== "failed" && Array.isArray(a.trades) ? a.trades.map((x) => [x.time, x.priceUsd] as const) : null;
    return tape && tape.length > 1 ? tape : sparkFor(t);
  };

  // the phone rows' price (the stream's landed price, else the board's) and 1 h change ("Heating up")
  const rowBy = useMemo(() => new Map((rows ?? []).map((r) => [tokenKey(r.token), r] as const)), [rows]);
  const priceOf = useMemo(() => (t: string) => live(liveKey(t))?.p ?? rowBy.get(tokenKey(t))?.priceUsd ?? null, [live, rowBy]);
  const ch1hOf = useMemo(() => (t: string) => rowBy.get(tokenKey(t))?.ch1h ?? null, [rowBy]);
  // the pinned "Featured" block, every view and both layouts: $STARKPAD, then the promoted tokens (no rank)
  const phonePins = useMemo(() => [...featuredShown.slice(0, 1), ...extrasShown], [featuredShown, extrasShown]);
  const showPins = !q.trim() && section !== "tek" && section !== "watchlist" && phonePins.length > 0;

  if (!data && error) return <p role="alert" className="py-8 text-center text-sm text-mut">Couldn&apos;t load the markets. Retrying…</p>;

  const featuredBlock = !q.trim() && (items === null ? (
    <div className={clsx("grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3", SP_GRID_GAP)}>{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[392px] rounded-2xl [@media(pointer:coarse)]:h-[404px] lg:h-[474px] lg:[@media(pointer:coarse)]:h-[498px] xl:h-[530px] xl:[@media(pointer:coarse)]:h-[554px]" />)}</div>
  ) : featured.length > 0 ? (
    <section aria-label="Featured on STARKPad" data-market-featured>
      <h3 className={SP_TITLE}>Featured</h3>
      <div className={clsx("grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3", SP_GRID_GAP)} data-featured-count={featured.length + (FEATURED_CARD ? extras.length : 0)}>{featuredShown.map((i) => <FeaturedCard key={i.token} i={i} note={isVet(i.token)?.note} flash={flashes.get(tokenKey(i.token))} spark={featuredSpark(i.token)} />)}
        {/* the promoted tokens (lib/starknet/featuredTokens.ts), the same card tagged "Featured": right under $STARKPAD on a
            phone, after the launches list and the TEK slot from tablets up (below $STARKPAD on desktop) */}
        {FEATURED_CARD && extrasShown.map((i) => <FeaturedCard key={i.token} i={i} tag={FEATURED_TAG} className="md:order-last" note={isVet(i.token)?.note} flash={flashes.get(tokenKey(i.token))} spark={featuredSpark(i.token)} />)}
        {/* beside $STARKPAD: one launches list (the promoted tokens pinned above its Trending order), then the TEK slot (blurred until a holder signs) */}
        <FeaturedSide rows={rows} curve={curve} curveStrkUsd={curveQ.data?.strkUsd ?? 0} onWarm={warm} pinned={phonePins} />
        <TekVettedSection />
      </div>
    </section>
  ) : null);

  if (preview !== undefined) {
    return (
      <div className={SP_SECTIONS} data-market-grid="preview">
        {featuredBlock}
        <div onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}>
        <div className="flex items-baseline justify-between gap-3">
          <h3 className={SP_TITLE}>Trending <TrendingHow text={TRENDING_HOW} className="align-middle font-sans font-normal" /></h3>
          {onSeeAll && <button type="button" onClick={onSeeAll} className="tap text-[13px] font-semibold text-[#EC796B] hover:underline">See all</button>}
        </div>
        {items !== null && <PinnedFeatured items={phonePins} onWarm={warm} className="mb-3" />}
        <Cards page={page} watch={watch} toggle={toggle} isVet={isVet} flashes={flashes} sparkOf={sparkFor} empty="No tokens yet." skeletons={Math.min(preview, 10)} />
        </div>
      </div>
    );
  }

  return (
    <div className={SP_SECTIONS} data-market-grid>
      {phone !== false && (
        <PhoneBoard className="md:hidden" items={enrichedLive} pins={phonePins} priceOf={priceOf} ch1hOf={ch1hOf} sparkOf={featuredSpark} q={q}
          quote={quote} onQuote={setQuote} quotes={chips} quoteLogo={chipLogos} status={status} onStatus={setStatus} sort={sort} onSort={setSort}
          section={section} onSection={setSection} watch={watch} onVisible={setPhoneVis} onWarm={warm} ownUnread={data?.ownUnread}
          tek={<div className="mx-auto max-w-xl"><TekSoonPanel /></div>} />
      )}
      {phone !== true && <div className={clsx(SP_SECTIONS, "max-md:hidden")} data-market-desktop>
      {/* landed trades of the tokens on screen, newest first (fixed height: nothing below moves) */}
      {view === "grid" && !q.trim() && <LiveSwapsStrip symbolOf={symbolOf} />}
      {view === "grid" && featuredBlock}
      {/* one toolbar row: the presets (one tap sets the two dropdowns beside them), Status, Sort and the view */}
      <div className="space-y-3" data-market-toolbar>
        <div className={SP_TOOLBAR}>
          {view === "grid" && (<>
            {/* one search per page: the page's top bar when it passes `q`, else this box */}
            {qExt === undefined && <TokenSearch rows={rows} q={q} onQ={setQ} className="w-full min-w-0 sm:w-auto sm:flex-1 sm:max-w-sm" vetted={data?.vetted} />}
            <div className="-mx-1 flex min-w-0 max-w-full gap-1 overflow-x-auto px-1 text-[13px] font-semibold [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="group" aria-label="Presets" data-market-presets>
              {MARKET_PRESETS.map((p) => (
                <button key={p.k} type="button" aria-pressed={preset === p.k} title={p.hint} onClick={() => { setStatus(p.status); setSort(p.sort); }} data-market-preset={p.k}
                  className={clsx("inline-flex min-h-[36px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]", preset === p.k ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.04] hover:text-fg")}>
                  {p.label}{preset === p.k && list ? <span className="num text-[11px] font-medium text-mut">{list.length}</span> : null}
                </button>
              ))}
            </div>
          </>)}
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {view === "grid" && (<>
              <SpSelect label="Status" prefix={status === "all" ? "Status:" : undefined} value={status} options={STATUS_OPTS} onChange={setStatus} />
              <SpSelect label="Sort" value={sort} options={SORT_OPTS} onChange={setSort} />
            </>)}
            <span className="flex items-center gap-0.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-0.5 text-xs font-semibold" role="group" aria-label="View">
              <button type="button" aria-pressed={view === "grid" && !dense} onClick={() => pickLayout(false)} data-view-btn="cards" className={clsx(VIEW_BTN, view === "grid" && !dense ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>Grid</button>
              <button type="button" aria-pressed={view === "grid" && dense} onClick={() => pickLayout(true)} data-view-btn="rows" className={clsx(VIEW_BTN, view === "grid" && dense ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>List</button>
              <button type="button" aria-pressed={view === "list"} onClick={() => pickView("list")} data-view-btn="table" className={clsx(VIEW_BTN, view === "list" ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>Table</button>
            </span>
          </span>
        </div>
      </div>

      {view === "list" ? <TerminalBoard data={data} error={error} q={qExt} /> : (<div className="space-y-4" data-market-body onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}>
        {/* the sections (the coral underline marks the open one) and, on the same line, the pair filter */}
        <div className="flex flex-wrap items-end gap-x-4 gap-y-2 border-b border-white/[0.06]">
          <div className="-mb-px flex min-w-0 max-w-full gap-1 overflow-x-auto text-[13px] font-semibold [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="tablist" aria-label="Sections">
            {SECTIONS.map((s) => (
              <button key={s.k} type="button" role="tab" aria-selected={section === s.k} onClick={() => setSection(s.k)} className={clsx("inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]", section === s.k ? "border-[#EC796B] text-fg" : "border-transparent text-mut hover:text-fg")}>
                <span className="grid place-items-center" aria-hidden>{s.icon}</span>{s.label}{s.k === "watchlist" && watch.size ? <span className="num ms-1 text-mut">{watch.size}</span> : null}
              </button>
            ))}
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-1 pb-1.5 text-xs font-semibold" role="group" aria-label="Pair" data-market-quotes>
            {chips.map((c) => (
              <button key={c} type="button" aria-pressed={quote === c} onClick={() => setQuote(c)} data-quote-chip={c}
                className={clsx("inline-flex min-h-[32px] items-center gap-1.5 rounded-full py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]", c === "all" ? "px-3" : "pl-1.5 pr-3", quote === c ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.04] hover:text-fg")}>
                {c === "all" ? <Layers size={14} /> : <TokenAvatar src={chipLogos.get(c)?.logo} symbol={c} address={chipLogos.get(c)?.address} size={20} />}
                {c === "all" ? "All" : chipLogos.get(c)?.label ?? c}
              </button>
            ))}
          </div>
        </div>
        {data?.ownUnread && <p role="status" className="text-[11px] text-mut">STARKPad&apos;s own launch list couldn&apos;t be read right now. Retrying.</p>}
        {section === "tek" ? <div className="mx-auto max-w-xl"><TekSoonPanel /></div> : (<>
          {showPins && items !== null && <PinnedFeatured items={phonePins} onWarm={warm} />}
          <p className="num flex items-center gap-2 text-[12px] leading-5 text-mut" data-market-count><span>{list ? `${list.length} tokens` : "-"}</span>{sort === "trending" && <TrendingHow text={TRENDING_HOW} />}</p>
          {rowsOn ? (
            <MarketList page={page} pager={pager} onPage={setPg} watch={watch} toggle={toggle} flashes={flashes} warm={warm} sparkOf={sparkFor}
              empty={section === "watchlist" ? "Star a token to keep it here." : q.trim() ? `No token matches "${q.trim()}".` : "Nothing matches these filters."} />
          ) : (
          <Cards page={page} watch={watch} toggle={toggle} isVet={isVet} flashes={flashes} sparkOf={sparkFor} skeletons={10}
            empty={section === "watchlist" ? "Star a token to keep it here." : q.trim() ? `No token matches "${q.trim()}".` : "Nothing matches these filters."} />
          )}
          {!rowsOn && list && page && list.length > page.length && (
            <div className="text-center"><button type="button" onClick={() => setShown((n) => n + GRID_PAGE)} className="btn-ghost min-h-[40px] !px-5 !text-[13px] [@media(pointer:coarse)]:min-h-[44px]">Show more <span className="num text-mut">({list.length - page.length})</span></button></div>
          )}
        </>)}
      </div>)}
      </div>}
    </div>
  );
}

/** one view button (List / Grid / Table) inside the segmented control */
const VIEW_BTN = "min-h-[32px] rounded-[10px] px-3 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]";

function Cards({ page, watch, toggle, isVet, flashes, sparkOf, empty, skeletons }: { page: MarketItem[] | null; watch: ReadonlySet<string>; toggle: (t: string) => void; isVet: (t: string) => { note?: string } | null; flashes: Map<string, FlashKind>; sparkOf: (token: string) => readonly SparkPt[] | undefined; empty: string; skeletons: number }) {
  const grid = "grid grid-cols-1 gap-4 lg:gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 min-[1440px]:grid-cols-5 min-[1920px]:grid-cols-6 min-[2560px]:grid-cols-7";
  if (page === null) return <div className={grid}>{Array.from({ length: skeletons }, (_, i) => <Skeleton key={i} className="h-[340px] rounded-2xl" />)}</div>;
  if (!page.length) return <p className="py-10 text-center text-sm text-mut">{empty}</p>;
  return <div className={grid} data-market-cards>{page.map((i) => <GridCard key={i.token} i={i} starred={watch.has(tokenKey(i.token))} onStar={() => toggle(i.token)} note={isVet(i.token)?.note} flash={flashes.get(tokenKey(i.token))} spark={sparkOf(i.token)} />)}</div>;
}

/** The 24 h change as a soft pill (green / red / grey); unknown reads "-". */
function Change({ v, className }: { v: number | null; className?: string }) {
  const flat = v === null || Math.abs(v) < 0.05;
  return <span dir="ltr" title="24h change" className={clsx("num shrink-0 rounded-md px-1.5 py-0.5 font-semibold leading-5", flat ? "bg-white/[0.05] text-mut" : (v as number) > 0 ? "bg-up/10 text-up" : "bg-down/10 text-down", className)}>{fmtChange(v === null ? null : Math.round(v * 10) / 10)}</span>;
}

/** The ATH line: "Recorded ATH" and "% of ATH" (or the curve's progress) over a thin bar; unknown = empty bar, "-". */
function Bar({ i, big = false }: { i: MarketItem; big?: boolean }) {
  const b = cardBar(i);
  const title = b.kind === "curve" ? "Bonding-curve progress to graduation" : `Last price vs the highest price in the recorded history STARKPad holds for this token${i.athMcapUsd !== null ? ` (ATH market cap ${usd(i.athMcapUsd)})` : ""}`;
  return (
    <span title={title} className="block" data-market-bar={b.kind}>
      <span className={clsx("flex items-baseline justify-between gap-2 leading-[18px] text-mut", big ? "text-[12px]" : "text-[11.5px]")}>
        <span>{b.kind === "curve" ? "Bonding curve" : "Recorded ATH"}</span>
        <span className="num font-medium text-fg/80">{b.label}</span>
      </span>
      <span className={clsx("mt-1.5 block overflow-hidden rounded-full bg-white/[0.07]", big ? "h-1.5" : "h-1")} role="progressbar" aria-label={b.kind === "curve" ? `${i.symbol} bonding curve progress` : `${i.symbol} share of recorded ATH`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={b.pct === null ? undefined : Math.round(b.pct)}>
        {b.pct !== null && <span className="block h-full rounded-full bg-[#EC796B]/85" style={{ width: `${Math.max(2, b.pct)}%` }} />}
      </span>
    </span>
  );
}

function Flags({ i, note }: { i: MarketItem; note?: string }) {
  const r = { token: i.token, symbol: i.symbol, name: i.name, official: i.official };
  return (<>
    {i.official && <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
    <LookalikePill r={r} />
    <EcosystemPill token={i.token} />
    <LockPill lock={i.lpLock} />
    <VetBadges vetted={i.vetted} note={note} r={r} {...vetFlagsOf(i)} />
  </>);
}

function Stat({ k, v, big = false }: { k: string; v: string; big?: boolean }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-[11px] leading-4 text-mut">{k}</span>
      <span className={clsx("num mt-0.5 truncate font-semibold leading-5 text-fg", big ? "text-[15px]" : "text-[14px]")}>{v}</span>
    </span>
  );
}

// Neutral surface, hairline border; the hover lifts the card and deepens its shadow (no coloured glow).
const CARD_SHELL = "flex h-full flex-col rounded-2xl border border-white/[0.06] bg-white/[0.022] transition duration-200 hover:-translate-y-0.5 hover:border-white/[0.16] hover:bg-white/[0.04] hover:shadow-[0_18px_40px_-24px_rgba(0,0,0,.85)] motion-reduce:hover:translate-y-0";

/** One card's body (grid and featured share it; featured is larger and carries Buy): logo, name and $TICKER / quote;
 *  badges on their own row; market cap and the 24 h change; the recorded price line; the ATH bar; Vol 24h and Holders. */
function CardBody({ i, note, big = false, spark }: { i: MarketItem; note?: string; big?: boolean; spark?: readonly SparkPt[] | null }) {
  const logo = big ? 56 : 44;
  return (<>
    <span className={clsx("flex min-w-0 items-center gap-3", big ? "pr-2" : "pr-7")}>
      <StarkpadBadge on={i.starkpad} size={logo}><TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={logo} square /></StarkpadBadge>
      <span className="min-w-0 flex-1">
        <span className={clsx("block truncate font-semibold leading-tight text-fg", big ? "text-[17px]" : "text-[15px]")}>{i.name || "-"}</span>
        <span className="mt-1 block truncate text-[12px] leading-4 text-mut"><bdi dir="ltr">${i.symbol || "-"}</bdi>{i.quoteSymbol ? <span className="text-mut/70"> / {i.quoteSymbol}</span> : null}</span>
      </span>
    </span>
    <span className="mt-3 flex max-h-[44px] min-h-[20px] min-w-0 shrink-0 flex-wrap items-center gap-1.5 overflow-hidden" data-card-flags><Flags i={i} note={note} /></span>
    <span className="mt-3 flex items-center justify-between gap-2">
      <span title="Market cap" className={clsx("num truncate font-display font-semibold leading-tight tracking-tight text-fg", big ? "text-[28px]" : "text-[22px]")}>{usd(i.mcapUsd)}</span>
      <Change v={i.ch24h} className={big ? "text-[13px]" : "text-[12px]"} />
    </span>
    {/* recorded prices only; its colour follows the 24 h change beside it, so the two never disagree */}
    <SparkArea pts={spark} tone={sparkTone(i.ch24h)} className={clsx("mt-2 shrink-0", big ? "h-11" : "h-9")} />
    <span className="mt-2.5 block"><Bar i={i} big={big} /></span>
    <span className="mt-3 grid grid-cols-2 gap-4 border-t border-white/[0.07] pt-3">
      <Stat k="Vol 24h" v={usd(i.volUsd)} big={big} />
      <Stat k="Holders" v={i.holders === null ? "-" : fmtCompact(i.holders)} big={big} />
    </span>
  </>);
}

/** A roomy grid card: logo, name and $TICKER / quote, star; market cap and 24h; the price line; Recorded ATH bar; Vol 24h
 *  and Holders; short address and age. The whole card opens the token's terminal page (the star, a 40 px target, sits on
 *  top of the link). Fixed height, so a loading grid (same-height skeletons) never jumps. */
function GridCard({ i, starred, onStar, note, flash: polled, spark }: { i: MarketItem; starred: boolean; onStar: () => void; note?: string; flash?: FlashKind; spark?: readonly SparkPt[] | null }) {
  // the big-buy pulse: the stream's own trade decides it while one shows (a sell never reads "Big buy")
  const trade = useSnTradeFlash()(i.token);
  const flash = bigOf(polled, trade, useSnBuyAmount()(i.token));
  return (
    <div className="relative h-[340px] min-w-0 rounded-2xl" data-grid-card data-sp-flash={flash === "big" ? flash : undefined} data-sp-trade={trade} onMouseEnter={() => warm(i.token)}>
      <BigBuyChip on={flash === "big"} />
      <BuyTag token={i.token} n={trade} />
      <Link prefetch={false} href={href(i.token)} onTouchStart={() => warm(i.token)} aria-label={`${i.name} ($${i.symbol})`} className={clsx(CARD_SHELL, "p-5")}>
        <CardBody i={i} note={note} spark={spark} />
        <span className="num mt-auto flex items-center justify-between gap-2 pt-2 text-[11.5px] leading-[18px] text-mut/80"><span className="truncate">{shortAddr(i.token)}</span><span className="shrink-0">{ageOf(i.createdAt)}</span></span>
      </Link>
      <button type="button" onClick={onStar} aria-pressed={starred} aria-label={starred ? `Remove ${i.symbol} from watchlist` : `Add ${i.symbol} to watchlist`}
        className={clsx("absolute right-2 top-2 grid h-8 w-8 place-items-center rounded-lg [@media(pointer:coarse)]:right-1 [@media(pointer:coarse)]:top-1 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 hover:bg-white/[0.06]", starred ? "text-[#F2C94C]" : "text-mut")}>
        <Star size={17} />
      </button>
    </div>
  );
}

/** A landed buy's size, popped at the card's top edge while the card flashes (owner 2026-12-09: "if there are buys,
 *  it needs to be flashy on their cards"). Absolute and decorative: nothing moves, nothing is announced. `n` is the
 *  card's flash value ("buy-0" / "buy-1"): as the key it restarts the pop on a back-to-back buy. */
function BuyTag({ token, n }: { token: string; n: string }) {
  const v = useSnBuyAmount()(token);
  if (!(v > 0) || !n.startsWith("buy")) return null;
  return <span key={n} aria-hidden className="sp-buy-tag num pointer-events-none absolute -top-2 right-12 z-10 rounded-full bg-[#3ee08f] px-2 py-px text-[11px] font-bold text-[#04210f] shadow-[0_6px_18px_-6px_rgba(62,224,143,.95)]" data-buy-tag>+{usd(v)}</span>;
}

/** "Big buy" for 3 s, over the card (absolute: nothing moves). */
function BigBuyChip({ on }: { on: boolean }) {
  if (!on) return null;
  return <span className="pointer-events-none absolute -top-2 left-3 z-10 rounded-full bg-[#3ee08f] px-2 py-px text-[10px] font-bold uppercase text-[#04210f] shadow-[0_6px_16px_-6px_rgba(62,224,143,.9)]" data-big-buy>Big buy</span>;
}
