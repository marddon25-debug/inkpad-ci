"use client";
// Discover, above the full table: the featured strip, then four panels (Trending now, TEK & Soon, Top gainers,
// STARKPad launches; TEK & Soon replaced New launches 2026-12-07, holder-gated: TekSoonPanel.tsx), the ranked ones each
// with "See all" that opens the table below on that tab. Desktop: a 2x2 grid that fits on one screen; phone: one swipeable row of panels. Numbers come from landed trades only; unknown reads "-".
import { LookalikePill } from "./LookalikePill";
import { LockPill } from "./LockPill";
import { VetBadges } from "./VetBadges";
import { vetLookup } from "@/lib/starknet/vetting";
import Link from "next/link";
import clsx from "clsx";
import { Fragment, useMemo } from "react";
import { T } from "@/lib/i18n/client";
import { fmtPct, fmtPrice, fmtUsdCompact, fmtCompact } from "@/lib/format";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Skeleton } from "@/components/ui";
import { EcosystemPill } from "./EcosystemPill";
import { TrendingHow } from "./PinnedFeatured";
import { TRENDING_HOW } from "@/lib/starknet/trendingScore";
import { trendingSplit, viewRows, type BoardRow, type BoardTab, type SortKey } from "@/lib/starknet/boardRows";
import { StarkpadBadge } from "./StarkpadBadge";
import { GOLD_ROW, RankMedal } from "./RankMedal";
import { StarkpadTokenBlock } from "./StarkpadTokenBlock";
import { STARKPAD_TOKEN } from "@/lib/starknet/starkpadToken";
import { Bolt } from "@/components/icons";
import { TekSoonPanel } from "./TekSoonPanel";

const NONE = { q: "", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false };
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
export const buyHref = (token: string, amt: number) => `/terminal/${token}?chain=starknet&buy=${amt}`;
const href = (token: string) => `/terminal/${token}?chain=starknet`;

import { ageOf } from "@/lib/starknet/age";
export { ageOf };
export function Ch({ v, className }: { v: number | null; className?: string }) {
  if (v === null) return <span className={clsx("text-mut", className)}>-</span>;
  return <span dir="ltr" className={clsx(v >= 0.05 ? "text-up" : v <= -0.05 ? "text-down" : "text-mut", className)}>{fmtPct(v, { sign: true, dp: Math.abs(v) >= 100 ? 0 : 1 })}</span>;
}

interface Panel { k: BoardTab; title: string; hint: string; metric: (r: BoardRow) => React.ReactNode; sub: (r: BoardRow) => string; empty: React.ReactNode }
const PANELS: Panel[] = [
  { k: "trending", title: "Trending now", hint: "", metric: (r) => <Ch v={r.ch24h} />, sub: (r) => `vol ${usd(r.volUsd)}`, empty: <T>Nothing traded in the last day.</T> },
  { k: "gainers", title: "Top gainers", hint: "24h price change", metric: (r) => <Ch v={r.ch24h} className="font-bold" />, sub: (r) => `mcap ${usd(r.mcapUsd)}`, empty: <T>No token is up in the last 24h.</T> },
  {
    k: "starkpad", title: "STARKPad launches", hint: "LP locked forever", metric: (r) => <span className="text-fg">{r.soldPct != null ? `${fmtPct(r.soldPct, { dp: r.soldPct < 10 ? 1 : 0 })} sold` : ageOf(r.createdAt)}</span>, sub: (r) => `mcap ${usd(r.mcapUsd)}`,
    empty: <><T>No STARKPad launches yet.</T> <a href="#launch" className="text-[#EC796B] hover:underline"><T>Launch one</T></a></>,
  },
];
const PER = 5;
const PINNED_IN_PANEL = 3;
/** Panel ranking: STARKPad launches by market cap (a launch nobody has bought yet, unknown cap, goes last). */
const PANEL_SORT: Record<BoardTab, SortKey> = { trending: "trend", new: "age", gainers: "ch24h", volume: "vol", starkpad: "mcap" };

export function DiscoverSections({ rows, buy, onSeeAll, onWarm, ownUnread, vetted }: { rows: BoardRow[] | null; buy: number; onSeeAll: (k: BoardTab) => void; onWarm: (token: string) => void; ownUnread?: boolean; /** the board's vetted map (team badges) */ vetted?: Record<string, { note?: string }> | null }) {
  const isVet = useMemo(() => vetLookup(vetted), [vetted]);
  const featured = useMemo(() => rows?.filter((r) => r.source === "featured") ?? [], [rows]);
  const lists = useMemo(() => {
    if (!rows) return null;
    const pool = rows.filter((r) => r.source !== "featured"); // the strip already shows them
    // Trending ranks every row honestly (owner 2026-12-12: the pinned tokens keep their organic place too)
    return Object.fromEntries(PANELS.map((p) => [p.k, viewRows(p.k === "trending" ? rows : pool, p.k, NONE, PANEL_SORT[p.k], true)])) as Record<BoardTab, BoardRow[]>;
  }, [rows]);
  // Trending: $STARKPAD and STARKPerps pinned in a "Featured" group (no rank), then the organic ranking
  const trend = useMemo(() => (lists ? trendingSplit(lists.trending, Date.now(), PINNED_IN_PANEL, rows ?? undefined) : null), [lists, rows]);
  return (
    <div className="space-y-3" data-discover>
      {featured.map((r) => <FeaturedStrip key={r.token} r={r} buy={buy} onWarm={onWarm} />)}
      <div className="-mx-4 flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto px-4 pb-1 md:mx-0 md:grid md:grid-cols-2 md:overflow-visible md:px-0 md:pb-0" data-discover-panels>
        {PANELS.map((p, pi) => (
          <Fragment key={p.k}>
          {pi === 1 && <TekSoonPanel />}
          <section aria-labelledby={`dp-${p.k}`} className={clsx("w-[86vw] max-w-[420px] shrink-0 snap-start rounded-2xl border p-3 md:w-auto md:max-w-none", p.k === "trending" ? "border-[#E8B93A]/50 bg-gradient-to-b from-[#E8B93A]/[0.07] to-white/[0.015] shadow-[0_0_24px_-10px_rgba(232,185,58,0.6)]" : "border-white/[0.07] bg-white/[0.015]")} data-discover-panel={p.k}>
            <header className="mb-1.5 flex items-baseline gap-2">
              <h3 id={`dp-${p.k}`} className={clsx("font-display text-[14px] font-semibold", p.k === "trending" && "text-[#F2C94C]")}><T>{p.title}</T></h3>
              {p.hint && <span className="hidden truncate text-[10.5px] text-mut sm:inline"><T>{p.hint}</T></span>}
              <button type="button" onClick={() => onSeeAll(p.k)} className="ms-auto shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-semibold text-[#EC796B] hover:bg-[#EC796B]/10" data-see-all={p.k}>
                <T>See all</T> <span aria-hidden className="inline-block rtl:rotate-180">→</span>
              </button>
            </header>
            {!lists ? (
              <div className="space-y-1.5">{Array.from({ length: PER }, (_, i) => <Skeleton key={i} className="h-9 rounded-lg" />)}</div>
            ) : p.k === "starkpad" && ownUnread ? (
              <p role="status" className="py-6 text-center text-[12px] text-mut"><T>STARKPad&apos;s launch list couldn&apos;t be read right now. Retrying.</T></p>
            ) : p.k === "trending" && trend && (trend.pinned.length || trend.organic.length) ? (
              <div className="space-y-1.5">
                {trend.pinned.length > 0 && (
                  <div className="rounded-xl border border-[#EC796B]/30 bg-[#EC796B]/[0.05] p-1" data-trending-pinned>
                    <p className="flex items-center gap-1.5 px-1 pb-0.5 text-[10px] font-bold uppercase tracking-wide text-[#EC796B]"><T>Featured</T></p>
                    <ol className="space-y-0.5">{trend.pinned.map((r, i) => <PanelRow key={r.token} r={r} i={i} p={p} buy={buy} onWarm={onWarm} isVet={isVet} pinned />)}</ol>
                  </div>
                )}
                <p className="flex items-center gap-1.5 px-1 text-[10px] text-mut" data-trending-organic><T>On-chain activity, no paid boosts</T><TrendingHow text={TRENDING_HOW} className="!px-0 !text-[10px]" /></p>
                <ol className="space-y-0.5">{trend.organic.slice(0, PER).map((r, i) => <PanelRow key={r.token} r={r} i={i} p={p} buy={buy} onWarm={onWarm} isVet={isVet} rank={i < 3 ? ((i + 1) as 1 | 2 | 3) : undefined} />)}</ol>
              </div>
            ) : lists[p.k].length ? (
              <ol className="space-y-0.5">
                {lists[p.k].slice(0, PER).map((r, i) => <PanelRow key={r.token} r={r} i={i} p={p} buy={buy} onWarm={onWarm} isVet={isVet} />)}
              </ol>
            ) : <p className="py-6 text-center text-[12px] text-mut">{p.empty}</p>}
          </section>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

function PanelRow({ r, i, p, buy, onWarm, rank, isVet, pinned = false }: { r: BoardRow; i: number; p: Panel; buy: number; onWarm: (t: string) => void; /** organic Trending top 3: gold */ rank?: 1 | 2 | 3; isVet?: (token: string) => { note?: string } | null; /** a "Featured" pin: no rank number */ pinned?: boolean }) {
  const vet = r.source === "starkpad" && isVet ? isVet(r.token) : null;
  const av = rank === 1 ? 30 : 26;
  return (
    <li className={clsx("group flex items-center gap-2 rounded-lg px-1 hover:bg-white/[0.04]", rank && GOLD_ROW, rank === 1 && "py-0.5")} onMouseEnter={() => onWarm(r.token)} data-rank={rank}>
      <Link prefetch={false} href={href(r.token)} onTouchStart={() => onWarm(r.token)} className="flex min-h-[40px] min-w-0 flex-1 items-center gap-2">
        {rank ? <RankMedal n={rank} size={rank === 1 ? 22 : 18} className="shrink-0" /> : <span className="num w-4 shrink-0 text-right text-[11px] text-mut" aria-hidden={pinned || undefined}>{pinned ? "" : i + 1}</span>}
        <StarkpadBadge on={r.source === "starkpad"} size={av}><TokenAvatar src={r.logo} symbol={r.symbol} address={r.token} size={av} square /></StarkpadBadge>
        <span className="min-w-0 flex-1">
          <span className={clsx("flex items-center gap-1 truncate font-bold", rank === 1 ? "text-[14px]" : "text-[13px]")}><bdi dir="ltr">${r.symbol}</bdi><LookalikePill r={r} /><EcosystemPill token={r.token} className="!text-[8.5px]" /><LockPill lock={r.lpLock} /><VetBadges vetted={!!vet} note={vet?.note} r={r} lpLock={r.lpLock} className="text-[8.5px]" />{r.official && <span className="rounded bg-[#EC796B] px-1 text-[8.5px] font-bold uppercase text-[#1a0b08]">Official</span>}</span>
          <span dir="ltr" className="block truncate text-start text-[10.5px] text-mut [unicode-bidi:plaintext]">{p.sub(r)}</span>
        </span>
        <span dir="ltr" className="num shrink-0 text-right text-[12.5px]">{p.metric(r)}</span>
      </Link>
      <Link prefetch={false} href={buyHref(r.token, buy)} aria-label={`Buy ${r.symbol} with ${buy} STRK`}
        className="shrink-0 rounded-md border border-[#EC796B]/40 px-1.5 py-1 text-[10.5px] font-bold text-[#EC796B] hover:bg-[#EC796B] hover:text-[#1a0b08] inline-flex items-center gap-0.5"><Bolt size={11} aria-hidden />{buy}</Link>
    </li>
  );
}

/** The owner's featured token: one wide card, its numbers on two lines on a phone (nothing clipped). */
function FeaturedStrip({ r, buy, onWarm }: { r: BoardRow; buy: number; onWarm: (t: string) => void }) {
  const stat = (label: string, v: React.ReactNode, cls = "") => (
    <span className={clsx("flex min-w-0 flex-col", cls)}><span className="text-[9.5px] uppercase tracking-wide text-mut"><T>{label}</T></span><span dir="ltr" className="num truncate text-start text-[13px] font-semibold [unicode-bidi:plaintext]">{v}</span></span>
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-[#EC796B]/45 bg-gradient-to-r from-[#EC796B]/[0.12] to-transparent px-3 py-2.5" data-board-featured onMouseEnter={() => onWarm(r.token)}>
      <Link prefetch={false} href={href(r.token)} onTouchStart={() => onWarm(r.token)} className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden sm:flex-none">
        <TokenAvatar src={r.logo} symbol={r.symbol} address={r.token} size={40} square />
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5 text-[15px] font-bold"><bdi dir="ltr" className="truncate">${r.symbol}</bdi><span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]"><T>Featured</T></span></span>
          <span className="block truncate text-[11px] text-mut">{r.name}</span>
        </span>
      </Link>
      <Link prefetch={false} href={buyHref(r.token, buy)} className="shrink-0 rounded-lg bg-[#EC796B] px-3 py-1.5 text-[12.5px] font-bold text-[#1a0b08] hover:brightness-110 sm:order-last">Buy {buy}<span className="hidden sm:inline"> STRK</span></Link>
      <div className="grid w-full grid-cols-4 gap-3 sm:flex sm:w-auto sm:flex-1 sm:gap-6">
        {stat("Price", fmtPrice(r.priceUsd))}
        {stat("24h", <Ch v={r.ch24h} />)}
        {stat("Mkt cap", usd(r.mcapUsd))}
        {stat("Volume", usd(r.volUsd))}
        {stat("Holders", r.holders === null ? "-" : fmtCompact(r.holders), "hidden lg:flex")}
      </div>
      {BigInt(r.token) === BigInt(STARKPAD_TOKEN) && <StarkpadTokenBlock compact className="w-full border-t border-[#EC796B]/20 pt-2" />}
    </div>
  );
}
