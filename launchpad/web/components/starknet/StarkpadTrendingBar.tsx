"use client";
// STARKPad's trending ticker (owner 2026-12-07: "we need trending bar to be in the top of the page", then "let the
// trending bar moving, in the top"): a slim full-width strip at the very top of every STARKPad page (/starknet/* and
// Starknet token pages), above the main nav, mounted once in the site layout. The top 10 by the market grid's trending
// sort (on-chain activity only, no paid boosts; lib/starknet/marketGrid.ts trendingTop) scroll by as a seamless marquee:
// the list twice in one track, moved by a CSS transform only (lib/starknet/marquee.ts: ~50 px/s whatever the width),
// paused on hover, keyboard focus or a touch. Each chip (logo, ticker, price, 24h %) opens its terminal page. Prices are
// live (lib/client/snLivePrices.ts) and every landed trade flashes its chip green / red. Reduced motion: still, and
// scrolled by hand. Fixed 48 px height from the first paint (skeleton chips), clipped sideways (never a page scroll).
// On Discover: the same polled board answer as the page (/api/starknet/launches?live=1&r=0, one shared store). On every
// other page (token, docs, terms): the bar's own small cut of that answer (?live=1&bar=1, lib/starknet/boardBar.ts: the
// top 16 rows, a few KB instead of the whole 378 KB board every 30 s). Unknown figures read "-".
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtPrice, fmtUsdCompact } from "@/lib/format";
import { FEATURED_TAG, featuredPins, pinTrending } from "@/lib/starknet/featuredTokens";
import { TRENDING_HOW } from "@/lib/starknet/trendingScore";
import { EcosystemPill } from "./EcosystemPill";
import { fmtChange } from "@/lib/terminalSearch";
import { boardRows } from "@/lib/starknet/boardRows";
import { barFlagged as flagged, type BarBoard } from "@/lib/starknet/boardBar";
import { holdOrder, marketItems, tokenKey, trendingTop, TRENDING_TOP, type MarketItem } from "@/lib/starknet/marketGrid";
import { marqueeSeconds } from "@/lib/starknet/marquee";
import { TokenAvatar } from "@/components/TokenAvatar";
import { useStarkpadActive } from "./StarkpadTheme";
import { applyTicks } from "@/lib/starknet/liveApply";
import { useSnLivePrices, useSnTradeFlash } from "@/lib/client/snLivePrices";

/** The board URL the STARKPad home polls (useBoard(0)): on Discover the same store, never a second request. */
export const TRENDING_BOARD_URL = "/api/starknet/launches?live=1&r=0";
/** Every other STARKPad page: the bar's cut of the same answer (same shape; the route's ?bar=1). */
export const TRENDING_BAR_URL = "/api/starknet/launches?live=1&bar=1";
/** Discover = the one page that polls the whole board (app/(site)/starknet/page.tsx; its layout's EarlyFetch rule). */
const isDiscoverPath = (path: string) => /^\/starknet\/?$/.test(path);

export function StarkpadTrendingBar() {
  const on = useStarkpadActive();
  const discover = isDiscoverPath(usePathname() ?? "");
  const q = usePoll<BarBoard>(on ? withBase(discover ? TRENDING_BOARD_URL : TRENDING_BAR_URL) : null, { every: 30_000, persist: true, enabled: on });
  // Discover <-> another page swaps the URL: the list on screen stays until the other answer lands (no skeleton flash)
  const shown = useRef<BarBoard | null>(null);
  if (q.data) shown.current = q.data;
  const d = q.data ?? shown.current;
  const rows = useMemo(() => (d ? boardRows(d.external ?? [], d.launches, d.featured ?? [], d.stats?.strkUsd ?? 0, undefined, d.older ?? []) : null), [d]);
  const items = useMemo(() => (rows ? marketItems({ rows }) : null), [rows]);
  const polledPrice = useMemo(() => new Map((rows ?? []).map((r) => [tokenKey(r.token), r.priceUsd])), [rows]);
  // paused (hover, keyboard focus or a touch): the chips keep their order with fresh numbers, and the poll's re-rank
  // waits until it moves again (it reshuffled the chips under the pointer)
  const [held, setHeld] = useState(false);
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = held || hover || focused;
  const frozen = useRef<MarketItem[] | null>(null);
  const list0 = useMemo(() => {
    if (!items) return null;
    const fresh = trendingTop(items, TRENDING_TOP, flagged);
    const out = paused && frozen.current ? holdOrder(frozen.current, fresh).slice(0, Math.max(TRENDING_TOP, frozen.current.length)) : fresh;
    frozen.current = out;
    return out;
  }, [items, paused]);
  // live: each chip's landed price, market cap and 24 h change pushed within ~1-3 s of a trade (one stream per tab,
  // shared with the grid); the rank stays the poll's. Every landed trade flashes its chip.
  // the pinned tokens (lib/starknet/featuredTokens.ts PINNED_FEATURED: $STARKPAD, then STARKPerps), tagged "Featured"
  // before the moving list, no rank; the list keeps its organic order, each token its own chip when it trends. Only
  // from the board's own rows.
  const pins0 = useMemo(() => {
    if (!items || !list0) return [];
    return pinTrending(list0, featuredPins(items)).pinned;
  }, [items, list0]);
  const live = useSnLivePrices(useMemo(() => (on && list0 ? [...pins0, ...list0].map((i) => i.token) : null), [on, list0, pins0]));
  const list = useMemo(() => applyTicks(list0, live), [list0, live]);
  const pins = useMemo(() => applyTicks(pins0, live) ?? pins0, [pins0, live]);
  const trade = useSnTradeFlash();
  const priceOf = (t: string) => live(t)?.p ?? polledPrice.get(tokenKey(t)) ?? null;

  // the marquee: one copy's width sets the duration (a constant speed); touch pauses until 2 s after the finger lifts
  const track = useRef<HTMLDivElement>(null);
  const [secs, setSecs] = useState(0);
  const resume = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const fit = () => setSecs(marqueeSeconds(el.scrollWidth / 2));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [list?.length]);
  useEffect(() => () => { if (resume.current) clearTimeout(resume.current); }, []);
  const touch = (down: boolean) => {
    if (resume.current) clearTimeout(resume.current);
    if (down) setHeld(true);
    else resume.current = setTimeout(() => setHeld(false), 2_000);
  };

  if (!on) return null;
  const chip = (i: MarketItem, copy: boolean) => {
    const p = priceOf(i.token);
    return (
      <li key={`${copy ? "b" : "a"}${i.token}`} className="shrink-0" aria-hidden={copy || undefined}>
        <Link prefetch={false} href={`/terminal/${i.token}?chain=starknet`} tabIndex={copy ? -1 : undefined} data-sp-trade={trade(i.token)}
          className="flex h-9 items-center gap-2 rounded-lg px-2.5 text-[12.5px] hover:bg-white/[0.06] [@media(pointer:coarse)]:h-10">
          <TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={20} square />
          <bdi dir="ltr" className="max-w-[8rem] truncate font-bold">{i.symbol ? `$${i.symbol}` : "-"}</bdi>
          <EcosystemPill token={i.token} className="!text-[9px]" />
          <span dir="ltr" className="num text-[11.5px] text-fg/85">{p !== null && p > 0 ? `$${fmtPrice(p)}` : "-"}</span>
          <span dir="ltr" className={clsx("num text-[11.5px]", i.ch24h === null || Math.abs(i.ch24h) < 0.05 ? "text-mut" : i.ch24h > 0 ? "text-up" : "text-down")}>{fmtChange(i.ch24h === null ? null : Math.round(i.ch24h * 10) / 10)}</span>
        </Link>
      </li>
    );
  };
  const moving = !!list && list.length > 0;
  return (
    <nav aria-label="Trending on STARKPad" className="border-b border-white/[0.06] bg-[#0b0b45]/70" data-sp-trending>
      <div className="mx-auto flex h-12 max-w-7xl items-center gap-3 px-3 sm:px-4">
        <span className="shrink-0 cursor-help text-[11px] font-bold uppercase tracking-wide text-[#F2C94C]" title={TRENDING_HOW}>Trending</span>
        {pins.length > 0 && <span className="flex min-w-0 shrink-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] max-w-[60%] lg:max-w-[72%] [&::-webkit-scrollbar]:hidden" role="group" aria-label="Featured" data-sp-pins>
        <span className="shrink-0 rounded-full px-1.5 py-px text-[9px] font-bold uppercase text-[#EC796B] ring-1 ring-inset ring-[#EC796B]/50" title="Promoted on STARKPad">{FEATURED_TAG}</span>
        {pins.map((i) => (
          <Link key={`pin-${i.token}`} prefetch={false} href={`/terminal/${i.token}?chain=starknet`} data-sp-trade={trade(i.token)} aria-label={`${i.name || i.symbol} ($${i.symbol}), featured`} data-sp-pinned
            className="flex h-9 min-w-0 shrink-0 items-center gap-2 overflow-hidden rounded-lg bg-[#EC796B]/[0.08] px-2.5 text-[12.5px] ring-1 ring-inset ring-[#EC796B]/30 hover:bg-[#EC796B]/[0.13] [@media(pointer:coarse)]:h-10">
            <TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={20} square />
            <bdi dir="ltr" className="min-w-0 max-w-[8rem] truncate font-bold max-sm:max-w-[5.5rem]">{i.symbol ? `$${i.symbol}` : "-"}</bdi>
            <EcosystemPill token={i.token} className="!text-[9px]" />
            <span dir="ltr" className="num whitespace-nowrap text-[11.5px] text-fg/85 max-lg:hidden" title="Market cap">Mkt cap {i.mcapUsd !== null ? fmtUsdCompact(i.mcapUsd) : "-"}</span>
            <span dir="ltr" className="num whitespace-nowrap text-[11.5px] text-fg/85 max-xl:hidden" title="Volume in the last 24 hours">Vol {i.volUsd !== null ? fmtUsdCompact(i.volUsd) : "-"}</span>
            <span dir="ltr" className={clsx("num text-[11.5px]", i.ch24h === null || Math.abs(i.ch24h) < 0.05 ? "text-mut" : i.ch24h > 0 ? "text-up" : "text-down")} title="24h change">{fmtChange(i.ch24h === null ? null : Math.round(i.ch24h * 10) / 10)}</span>
          </Link>
        ))}
        </span>}
        <div className="sp-marquee relative h-full min-w-0 flex-1 overflow-hidden" data-paused={held || undefined}
          onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)} onFocus={() => setFocused(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
          onTouchStart={() => touch(true)} onTouchEnd={() => touch(false)} onTouchCancel={() => touch(false)}>
          <div ref={track} className={clsx("flex h-full w-max items-center", moving && secs > 0 && "sp-marquee-track")}
            style={moving && secs > 0 ? ({ "--sp-marquee-s": `${secs}s` } as React.CSSProperties) : undefined}>
            {list === null ? <ol className="flex items-center gap-2">{Array.from({ length: 8 }, (_, n) => <li key={n} className="shrink-0"><span className="skeleton block h-8 w-40 rounded-lg" /></li>)}</ol> :
              list.length === 0 ? <p className="text-[11px] text-mut">{q.error ? "Couldn't read the trending list. Retrying." : "Nothing traded in the last day."}</p> : (<>
                <ol className="flex items-center gap-2 pr-2">{list.map((i) => chip(i, false))}</ol>
                {/* the second copy makes the loop seamless (hidden from screen readers and the tab order; none under reduced motion) */}
                <ol className="sp-marquee-copy flex items-center gap-2 pr-2" aria-hidden>{list.map((i) => chip(i, true))}</ol>
              </>)}
          </div>
        </div>
      </div>
    </nav>
  );
}
