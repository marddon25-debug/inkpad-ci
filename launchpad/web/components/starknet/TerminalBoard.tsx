"use client";
// Discover as a terminal: one dense, sortable table of everything tradeable on Starknet (STARKPad's own
// launches + other launchpads' tokens). Numbers come from landed trades only; unknown reads "-".
import { T } from "@/lib/i18n/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { currentStarknetConnection } from "@/lib/client/starknetWallet";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { prefetch } from "@/lib/client/poll";
import { fmtCompact, fmtPct, fmtPrice, fmtUsdCompact } from "@/lib/format";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Skeleton } from "@/components/ui";
import { boardRows, trendingSplit, viewRows, TAB_SORT, type BoardFilter, type BoardRow, type BoardTab, type SortKey } from "@/lib/starknet/boardRows";
import { splitTableRows } from "@/lib/starknet/vetting";
import { boardRowLookalike } from "@/lib/starknet/tokenSearch";
import { GOLD_ROW, RankMedal } from "./RankMedal";
import { LaunchBoard, type BoardData } from "./LaunchBoard";
import { StarkpadBadge } from "./StarkpadBadge";
import { DiscoverSections } from "./DiscoverSections";
import { Bolt } from "@/components/icons";
import { SpSelect } from "@/components/SpSelect";
import { STRK } from "@/lib/starknet/constants";
import { TokenSearch } from "./TokenSearch";
import { VetBadges } from "./VetBadges";
import { EcosystemPill } from "./EcosystemPill";
import { TrendingHow } from "./PinnedFeatured";
import { TRENDING_HOW } from "@/lib/starknet/trendingScore";

/** A token logo; STARKPad launches carry the STARKPad mark on the corner (pump.fun-style pill). */
export function BoardAvatar({ r, size }: { r: Pick<BoardRow, "logo" | "symbol" | "token" | "source">; size: number }) {
  return (
    <StarkpadBadge on={r.source === "starkpad"} size={size}>
      <TokenAvatar src={r.logo} symbol={r.symbol} address={r.token} size={size} square />
    </StarkpadBadge>
  );
}

const TABS: { k: BoardTab; label: string }[] = [
  { k: "trending", label: "Trending" }, { k: "new", label: "New pairs" }, { k: "gainers", label: "Top gainers" }, { k: "volume", label: "Top volume" }, { k: "starkpad", label: "STARKPad launches" },
];
const COLS: { k: SortKey | null; label: string; w: string; title?: string }[] = [
  { k: null, label: "Token", w: "minmax(190px,1.6fr)" },
  { k: "price", label: "Price", w: "92px" },
  { k: "ch5m", label: "5m", w: "64px" },
  { k: "ch1h", label: "1h", w: "64px" },
  { k: "ch6h", label: "6h", w: "64px" },
  { k: "ch24h", label: "24h", w: "68px" },
  { k: "vol", label: "Volume", w: "84px", title: "24h volume" },
  { k: "liq", label: "Liquidity", w: "84px" },
  { k: "mcap", label: "Mkt cap", w: "88px" },
  { k: "txns", label: "Txns", w: "60px", title: "Trades in the last 24h" },
  { k: "holders", label: "Holders", w: "68px" },
  { k: "age", label: "Age", w: "56px" },
  { k: null, label: "", w: "76px" },
];
const GRID = COLS.map((c) => c.w).join(" ");
const ROW_H = 48;
/** Phones (under 768 px): one compact row per token instead of the 1,100 px wide table (2026-12-07 polish). */
const ROW_M = 60;
function useNarrow(): boolean {
  // seeded from the media query (the board renders in the browser only): a phone flashed the 1,100 px table first
  const [n, setN] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches);
  useEffect(() => {
    const m = window.matchMedia("(max-width: 767px)");
    const on = () => setN(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return n;
}
const PRESETS = [5, 10, 25, 50, 100];
const SETTINGS_KEY = "unipad.sn-board.v1";

const warmed = new Set<string>();
function warm(token: string) {
  if (warmed.has(token)) return;
  warmed.add(token);
  prefetch(withBase(`/api/terminal/${token}?chain=starknet`), { persist: true });
  prefetch(withBase(`/api/starknet/chart?token=${token}&tf=15m`));
  void import("@/components/PriceChart").catch(() => {});
}

function age(ms: number): string {
  if (!ms) return "-";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 60) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / 86400 / 30)}mo`;
}
function Ch({ v }: { v: number | null }) {
  if (v === null) return <span className="text-mut">-</span>;
  return <span className={v >= 0.05 ? "text-up" : v <= -0.05 ? "text-down" : "text-mut"}>{fmtPct(v, { sign: true, dp: Math.abs(v) >= 100 ? 0 : 1 })}</span>;
}
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));

interface Saved { buy: number; view: "table" | "cards"; minLiq: number; minVol: number; maxAgeH: number; hideNoLiq: boolean }
const DEFAULTS: Saved = { buy: 10, view: "table", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false };

export function TerminalBoard({ data, error = false, q: qExt }: { data: BoardData | null; error?: boolean; /** the page's one search (STARKPad's top bar): set = no search box of its own */ q?: string }) {
  const [tab, setTab] = useState<BoardTab>("trending");
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean } | null>(null);
  const [qOwn, setQ] = useState("");
  const q = qExt ?? qOwn;
  const [s, setS] = useState<Saved>(DEFAULTS);
  const [showFilters, setShowFilters] = useState(false);
  useEffect(() => {
    try { const v = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null"); if (v && typeof v === "object") setS({ ...DEFAULTS, ...v }); } catch { /* fresh */ }
  }, []);
  const save = (p: Partial<Saved>) => setS((x) => { const n = { ...x, ...p }; try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(n)); } catch { /* private mode */ } return n; });

  const rows = useMemo(() => (data ? boardRows(data.external ?? [], data.launches, data.featured ?? [], data.stats?.strkUsd ?? 0, undefined, data.older ?? []) : null), [data]);
  const f: BoardFilter = { q, minLiq: s.minLiq, minVol: s.minVol, maxAgeH: s.maxAgeH, hideNoLiq: s.hideNoLiq };
  const sk = sort?.k ?? TAB_SORT[tab];
  const desc = sort ? sort.desc : true;
  const view = useMemo(() => (rows ? viewRows(rows, tab, f, sk, desc) : null), [rows, tab, q, s.minLiq, s.minVol, s.maxAgeH, s.hideNoLiq, sk, desc]); // eslint-disable-line react-hooks/exhaustive-deps
  // Trending in its own order (no search, the default sort): $STARKPAD and STARKPerps pinned in a "Featured" group
  // above (no rank), then the organic ranking (where they keep their honest place) with its top 3 in gold. Any other sort or a search: one plain list.
  const ranked = tab === "trending" && !sort && !q.trim();
  // Utility above Memes (owner 2026-12-07): STARKPad launches that are vetted (first; by 24h activity under the default
  // sort) or utility-kind (then, labeled Unvetted), out of the SAME shown rows (search, filters, tab, sort applied).
  // The rest (memes and other launchpads' tokens) keeps its table and its trending order. lib/starknet/vetting.ts.
  const split = useMemo(() => (view && data ? splitTableRows(view, data.launches, data.vetted, !sort && !q.trim()) : null), [view, data, sort, q]);
  const util = split?.utility ?? [];
  const rest = split ? split.rest : view;
  const trend = useMemo(() => (ranked && rest ? trendingSplit(rest, Date.now(), undefined, rows ?? undefined) : null), [ranked, rest, rows]);
  // the pinned "Featured" group sits above every tab's list when nothing is searched (not only Trending)
  const pins = useMemo(() => (!q.trim() && rows ? trendingSplit([], Date.now(), undefined, rows).pinned : []), [q, rows]);
  const nFilters = (s.minLiq > 0 ? 1 : 0) + (s.minVol > 0 ? 1 : 0) + (s.maxAgeH > 0 ? 1 : 0) + (s.hideNoLiq ? 1 : 0);

  if (!data && error) return <p role="alert" className="py-8 text-center text-sm text-mut">Couldn&apos;t load the board. Retrying…</p>;
  const seeAll = (k: BoardTab) => {
    setTab(k); setSort(null); setQ("");
    if (s.view !== "table") save({ view: "table" });
    requestAnimationFrame(() => document.getElementById("sn-all")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const pick = (k: SortKey) => setSort((x) => (x?.k === k ? { k, desc: !x.desc } : { k, desc: true }));

  return (
    <div className="space-y-3" data-board="terminal">
      {!q && s.view === "table" && <DiscoverSections rows={rows} buy={s.buy} onWarm={warm} ownUnread={!!data?.ownUnread} onSeeAll={seeAll} vetted={data?.vetted} />}

      <h3 id="sn-all" className="scroll-mt-24 pt-2 font-display text-[15px] font-semibold"><T>All Starknet tokens</T>{view ? <span className="num ms-2 text-[12px] font-normal text-mut">{view.length}</span> : null}</h3>
      <div className="flex flex-wrap items-center gap-1 text-xs font-semibold" role="tablist" aria-label="Board">
        {TABS.map((t) => (
          <button key={t.k} type="button" role="tab" aria-selected={tab === t.k} onClick={() => { setTab(t.k); setSort(null); }}
            className={clsx("min-h-[34px] whitespace-nowrap rounded-full px-3 py-1", tab === t.k ? "bg-white/[0.1] text-fg" : "text-mut hover:text-fg")}><T>{t.label}</T></button>
        ))}
        <span className="ml-auto flex items-center gap-1">
          <button type="button" aria-pressed={s.view === "table"} onClick={() => save({ view: "table" })} className={clsx("rounded-lg px-2 py-1", s.view === "table" ? "bg-white/[0.08] text-fg" : "text-mut")}><T>Table</T></button>
          <button type="button" aria-pressed={s.view === "cards"} onClick={() => save({ view: "cards" })} className={clsx("rounded-lg px-2 py-1", s.view === "cards" ? "bg-white/[0.08] text-fg" : "text-mut")}><T>Cards</T></button>
        </span>
      </div>

      {s.view === "cards" ? <LaunchBoard data={data} error={error} q={qExt} /> : (<>
        <div className="flex flex-wrap items-center gap-2">
          {qExt === undefined && <TokenSearch rows={rows} q={q} onQ={setQ} className="w-full min-w-0 sm:w-auto sm:flex-1 sm:max-w-sm" vetted={data?.vetted} />}
          <button type="button" aria-expanded={showFilters} onClick={() => setShowFilters((o) => !o)} className="rounded-lg border border-white/[0.08] px-2.5 py-1.5 text-xs font-semibold text-fg">Filters{nFilters ? ` (${nFilters})` : ""}</button>
          <span className="flex items-center gap-1.5 text-xs text-mut">Quick buy
            <SpSelect label="Quick buy amount in STRK" value={s.buy} onChange={(v) => save({ buy: v })}
              options={PRESETS.map((p) => ({ v: p, label: `${p} STRK`, icon: <TokenAvatar symbol="STRK" address={STRK.address} size={16} /> }))} />
          </span>
        </div>
        {showFilters && (
          <div className="grid grid-cols-2 gap-2 rounded-xl border border-white/[0.07] p-3 text-xs sm:grid-cols-4" data-board-filters>
            <NumSel label="Min liquidity" v={s.minLiq} opts={[0, 100, 1000, 10000]} on={(v) => save({ minLiq: v })} usd />
            <NumSel label="Min 24h volume" v={s.minVol} opts={[0, 100, 1000, 10000]} on={(v) => save({ minVol: v })} usd />
            <NumSel label="Max age" v={s.maxAgeH} opts={[0, 1, 6, 24, 168]} on={(v) => save({ maxAgeH: v })} fmt={(h) => (h === 0 ? "Any" : h < 24 ? `${h}h` : `${h / 24}d`)} />
            <label className="flex items-center gap-2 self-end pb-1.5 text-fg"><input type="checkbox" checked={s.hideNoLiq} onChange={(e) => save({ hideNoLiq: e.target.checked })} /> Hide no liquidity</label>
          </div>
        )}
        {tab === "starkpad" && data?.ownUnread && <p role="status" className="text-[11px] text-mut">STARKPad&apos;s own launch list couldn&apos;t be read right now. Retrying.</p>}
        {util.length > 0 && (
          <section data-board-section="utility">
            <h4 className="mb-1 font-display text-[13px] font-semibold"><T>Utility</T><span className="num ms-2 text-[11px] font-normal text-mut">{util.length}</span></h4>
            <Table rows={util} sort={sk} desc={desc} onSort={pick} buy={s.buy} empty="" compact={util.length <= 12} />
          </section>
        )}
        {util.length > 0 && <h4 data-board-section="memes" className="font-display text-[13px] font-semibold"><T>Memes</T></h4>}
        {pins.length > 0 && (
          <div className="rounded-xl border border-[#EC796B]/35 bg-[#EC796B]/[0.05] p-2" data-trending-pinned>
            <p className="mb-1 flex flex-wrap items-baseline gap-x-2 text-[11px]"><span className="font-bold uppercase tracking-wide text-[#EC796B]"><T>Featured</T></span></p>
            <Table rows={pins} sort={sk} desc={desc} onSort={pick} buy={s.buy} empty="" compact />
          </div>
        )}
        {tab === "trending" && <p className="flex flex-wrap items-center gap-2 text-[11px] text-mut" data-trending-organic>Ranked by on-chain activity only. No paid boosts.<TrendingHow text={TRENDING_HOW} /></p>}
        <Table rows={trend ? trend.organic : rest} ranked={!!trend} sort={sk} desc={desc} onSort={pick} buy={s.buy} empty={util.length ? "No memes here." : q ? `No token matches “${q.trim()}”.` : tab === "starkpad" ? "No STARKPad launches yet." : "Nothing matches these filters."} />
        <p className="text-[10.5px] text-mut">Liquidity is shown for STARKPad pools; other launchpads don&apos;t publish it (&quot;-&quot;). Txns = trades in the last 24h. Prices update from landed trades.</p>
      </>)}
    </div>
  );
}

function NumSel({ label, v, opts, on, usd: isUsd, fmt }: { label: string; v: number; opts: number[]; on: (v: number) => void; usd?: boolean; fmt?: (n: number) => string }) {
  return (
    <span className="flex flex-col gap-1 text-mut">{label}
      <SpSelect label={label} value={v} onChange={on} options={opts.map((o) => ({ v: o, label: fmt ? fmt(o) : o === 0 ? "Any" : isUsd ? `$${fmtCompact(o)}` : String(o) }))} />
    </span>
  );
}

/** Not the official token, but its ticker or name reads like $STARKPAD / a core token (audit 2026-12-07 M3). */
function LookalikePill({ r }: { r: BoardRow }) {
  const like = boardRowLookalike(r);
  return like ? <span title={`Not the real $${like}: a different contract with a look-alike ticker or name`} className="rounded bg-red-500/20 px-1 text-[9px] font-bold text-red-300" data-lookalike><T>Look-alike</T></span> : null;
}
/** Utility rows: "Vetted by STARKPad team" + "SAFU" (STARKPad's vetted list; any red flag hides both) or "Unvetted". */
function VetPill({ r }: { r: BoardRow }) {
  if (r.vet === "vetted") return <VetBadges vetted lookalike={boardRowLookalike(r)} lpLock={r.lpLock} />;
  if (r.vet === "unvetted") return <span title="Utility token not reviewed by STARKPad yet" className="rounded bg-white/[0.06] px-1 text-[9px] font-bold uppercase text-mut" data-unvetted><T>Unvetted</T></span>;
  return null;
}
const buyHref = (token: string, amt: number) => `/terminal/${token}?chain=starknet&buy=${amt}`;

/** The quick-buy link. The pointer reaching it (or a finger touching it) warms what the click needs: the token page's
 *  route, the swap box's code and the exact dry run of this buy for the connected Starknet wallet (a price quote with
 *  none), so the page opens with a signable price instead of starting its quote then. Never signs or sends. */
const quickWarm = new Set<string>();
function QuickBuy({ href, token, symbol, buy, className }: { href: string; token: string; symbol: string; buy: number; className: string }) {
  const router = useRouter();
  const onWarm = () => {
    const taker = currentStarknetConnection()?.address;
    const k = `${href}|${taker ?? ""}`;
    if (quickWarm.has(k)) return;
    quickWarm.add(k);
    setTimeout(() => quickWarm.delete(k), 12_000);
    warm(token); // the page's data + chart, as the row hover does
    router.prefetch(href);
    void import("./SwapBox").then((m) => m.prewarmSnBuy(token, String(buy), taker)).catch(() => {});
  };
  return (
    <Link prefetch={false} href={href} onPointerEnter={onWarm} onFocus={onWarm} onTouchStart={onWarm} aria-label={`Buy ${symbol} with ${buy} STRK`} className={className}>
      <Bolt size={12} aria-hidden />{buy}
    </Link>
  );
}

function Table({ rows, sort, desc, onSort, buy, empty, ranked, compact }: { rows: BoardRow[] | null; sort: SortKey; desc: boolean; onSort: (k: SortKey) => void; buy: number; empty: string; /** top 3 in gold */ ranked?: boolean; /** a short pinned list: no height cap */ compact?: boolean }) {
  const box = useRef<HTMLDivElement | null>(null);
  const ro = useRef<ResizeObserver | null>(null);
  const [top, setTop] = useState(0);
  const [h, setH] = useState(640);
  // a callback ref: the scroll box exists only after the skeleton render (rows === null), so a mount-time effect found
  // nothing and the height stayed 640 forever; this also follows the swap between the phone list and the table
  const setBox = useCallback((el: HTMLDivElement | null) => {
    ro.current?.disconnect();
    ro.current = null;
    box.current = el;
    if (!el) return;
    const r = new ResizeObserver(() => setH(el.clientHeight || 640));
    r.observe(el);
    ro.current = r;
  }, []);
  // a new sort scrolls back up; a row arriving or leaving does not (it jumped to the top under the reader)
  useEffect(() => { box.current?.scrollTo({ top: 0 }); setTop(0); }, [sort, desc]);
  const narrow = useNarrow();
  if (rows === null) return <div className="space-y-1.5">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>;
  if (!rows.length) return <p className="py-8 text-center text-sm text-mut">{empty}</p>;
  if (narrow) {
    const f = Math.max(0, Math.floor(top / ROW_M) - 8);
    const l = Math.min(rows.length, Math.ceil((top + h) / ROW_M) + 8);
    return (
      <div ref={setBox} onScroll={(e) => setTop((e.target as HTMLDivElement).scrollTop)} className={clsx("overflow-y-auto rounded-xl border border-white/[0.07] overscroll-contain", !compact && "max-h-[70vh]")} data-board-list={compact ? "pinned" : ""} role="list" aria-label="Starknet tokens">
        <div style={{ height: rows.length * ROW_M, position: "relative" }}>
          {rows.slice(f, l).map((r, i) => <MobileRow key={r.token + r.source} r={r} buy={buy} y={(f + i) * ROW_M} rank={ranked && f + i < 3 ? ((f + i + 1) as 1 | 2 | 3) : undefined} />)}
        </div>
      </div>
    );
  }
  // Virtualized: only the rows in view (plus a margin) are in the page; 470 rows stay cheap on a phone.
  const first = Math.max(0, Math.floor(top / ROW_H) - 8);
  const last = Math.min(rows.length, Math.ceil((top + h) / ROW_H) + 8);
  return (
    <div ref={setBox} onScroll={(e) => setTop((e.target as HTMLDivElement).scrollTop)} className={clsx("overflow-auto rounded-xl border border-white/[0.07] overscroll-contain", !compact && "max-h-[70vh]")} data-board-table={compact ? "pinned" : ""}>
      <div className="min-w-[1100px]" role="table" aria-rowcount={rows.length} aria-label="Starknet tokens">
        <div role="row" className="sticky top-0 z-10 grid items-center border-b border-white/[0.08] bg-[#0c0c4f] px-2 text-[10.5px] font-semibold uppercase tracking-wide text-mut" style={{ gridTemplateColumns: GRID, height: 34 }}>
          {COLS.map((c, i) => (
            <span key={i} role="columnheader" aria-sort={c.k && c.k === sort ? (desc ? "descending" : "ascending") : undefined} className={clsx(i === 0 ? "sticky left-0 bg-[#0c0c4f] pl-1" : "text-right", i === COLS.length - 1 && "text-center")}>
              {c.k ? <button type="button" title={c.title} onClick={() => onSort(c.k!)} className={clsx("hover:text-fg", c.k === sort && "text-fg")}><T>{c.label}</T>{c.k === sort ? (desc ? " ↓" : " ↑") : ""}</button> : c.label ? <T>{c.label}</T> : null}
            </span>
          ))}
        </div>
        <div style={{ height: rows.length * ROW_H, position: "relative" }}>
          {rows.slice(first, last).map((r, i) => <Row key={r.token + r.source} r={r} buy={buy} y={(first + i) * ROW_H} rank={ranked && first + i < 3 ? ((first + i + 1) as 1 | 2 | 3) : undefined} />)}
        </div>
      </div>
    </div>
  );
}

function MobileRow({ r, buy, y, rank }: { r: BoardRow; buy: number; y: number; rank?: 1 | 2 | 3 }) {
  return (
    <div role="listitem" data-rank={rank} className={clsx("absolute inset-x-0 flex items-center gap-2.5 border-b border-white/[0.04] px-2.5", rank && GOLD_ROW)} style={{ height: ROW_M, transform: `translateY(${y}px)` }}>
      <Link prefetch={false} href={`/terminal/${r.token}?chain=starknet`} onTouchStart={() => warm(r.token)} className="flex min-w-0 flex-1 items-center gap-2.5">
        {rank && <RankMedal n={rank} size={18} className="shrink-0" />}
        <BoardAvatar r={r} size={32} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1 truncate text-[13px] font-bold">${r.symbol}
            {r.official && <span className="rounded bg-[#EC796B] px-1 text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
            <LookalikePill r={r} /><EcosystemPill token={r.token} /><VetPill r={r} />
          </span>
          <span className="block truncate text-[11px] text-mut"><span className="num text-fg/80">{usd(r.mcapUsd)}</span> mcap · {r.name}</span>
        </span>
        <span className="shrink-0 text-right">
          <span className="num block text-[12.5px]">{fmtPrice(r.priceUsd)}</span>
          <span className="num block text-[11px]"><Ch v={r.ch24h} /></span>
        </span>
      </Link>
      <QuickBuy href={buyHref(r.token, buy)} token={r.token} symbol={r.symbol} buy={buy} className="inline-flex min-h-[36px] shrink-0 items-center gap-0.5 rounded-lg border border-[#EC796B]/50 px-2 text-[11px] font-bold text-[#EC796B] active:bg-[#EC796B] active:text-[#1a0b08]" />
    </div>
  );
}

function Row({ r, buy, y, rank }: { r: BoardRow; buy: number; y: number; rank?: 1 | 2 | 3 }) {
  const href = `/terminal/${r.token}?chain=starknet`;
  return (
    <div role="row" data-rank={rank} className={clsx("group absolute inset-x-0 grid items-center border-b border-white/[0.04] px-2 text-xs hover:bg-white/[0.03]", rank && GOLD_ROW, rank && "rounded-lg")} style={{ gridTemplateColumns: GRID, height: ROW_H, transform: `translateY(${y}px)` }} onMouseEnter={() => warm(r.token)}>
      <Link role="cell" prefetch={false} href={href} onTouchStart={() => warm(r.token)} className={clsx("sticky left-0 flex min-w-0 items-center gap-2 pl-1 pr-2", rank ? "bg-[#1a1640] group-hover:bg-[#211b4a]" : "bg-[#0b0b45] group-hover:bg-[#10104f]")}>
        {rank && <RankMedal n={rank} size={rank === 1 ? 22 : 18} className="shrink-0" />}
        <BoardAvatar r={r} size={rank === 1 ? 32 : 28} />
        <span className="min-w-0">
          <span className={clsx("flex items-center gap-1 truncate font-bold", rank === 1 && "text-[13.5px]")}>${r.symbol}
                        {r.source === "launchy" && <span className="rounded bg-white/[0.07] px-1 text-[9px] font-semibold text-mut">Ekubo</span>}
            {r.source === "qubyt" && <span className="rounded bg-white/[0.07] px-1 text-[9px] font-semibold text-mut">Qubyt</span>}
            {r.official && <span className="rounded bg-[#EC796B] px-1 text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
            <LookalikePill r={r} /><EcosystemPill token={r.token} /><VetPill r={r} />
          </span>
          <span className="block truncate text-[10.5px] text-mut">{r.name}{r.source === "starkpad" ? (r.lpLock === "not-effective" ? " · Not effectively locked" : r.lpLock === "unknown" ? "" : " · LP locked") : r.quoteSymbol && r.quoteSymbol !== "STRK" ? ` · ${r.quoteSymbol} pair` : ""}</span>
        </span>
      </Link>
      <span role="cell" className="num text-right">{fmtPrice(r.priceUsd)}</span>
      <span role="cell" className="num text-right"><Ch v={r.ch5m} /></span>
      <span role="cell" className="num text-right"><Ch v={r.ch1h} /></span>
      <span role="cell" className="num text-right"><Ch v={r.ch6h} /></span>
      <span role="cell" className="num text-right"><Ch v={r.ch24h} /></span>
      <span role="cell" className="num text-right">{usd(r.volUsd)}</span>
      <span role="cell" className="num text-right">{usd(r.liqUsd)}</span>
      <span role="cell" className="num text-right font-semibold">{usd(r.mcapUsd)}</span>
      <span role="cell" className="num text-right">{r.txns === null ? "-" : fmtCompact(r.txns)}</span>
      <span role="cell" className="num text-right">{r.holders === null ? "-" : fmtCompact(r.holders)}</span>
      <span role="cell" className="num text-right text-mut">{age(r.createdAt)}</span>
      <span role="cell" className="text-center">
        <QuickBuy href={buyHref(r.token, buy)} token={r.token} symbol={r.symbol} buy={buy} className="inline-flex items-center gap-1 rounded-md border border-[#EC796B]/50 px-2 py-1 text-[11px] font-bold text-[#EC796B] hover:bg-[#EC796B] hover:text-[#1a0b08]" />
      </span>
    </div>
  );
}
