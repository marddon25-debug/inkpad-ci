"use client";
// The featured slot on STARKPad's Discover ($STARKPAD, lib/starknet/marketGrid.ts pickFeatured), as the row's hero
// (owner 2026-12-10: "this section needs to be attractive, not sleepy"; it was MarketGrid.tsx's FeaturedCard). A
// brand-gradient edge with one slow beam of light; the market cap large, flashing green / red when a landed trade's
// tick moves it; the recorded price line drawn in once, its last point ringing on each landed trade; 24h change, Vol,
// Txns, Holders and the recorded-ATH share; quick buys (?buy= fills the token page's swap box, nothing is signed here)
// and Buy; the address, age and the last landed trade.
// Real data only, as before: numbers come from landed trades (the board, the token's terminal answer, the tab's one
// price stream), unknown reads "-", and nothing moves except on a real update, the edge aside. prefers-reduced-motion:
// no beam, no draw-in, no ring, a still tint for a moved figure (lib/starknet/featuredLive.ts, featuredFx.ts).
// Its own copies of MarketGrid's warm / Flags / BuyTag / BigBuyChip: importing them from MarketGrid.tsx (which imports
// this file) would be an import cycle.
import { memo, useId } from "react";
import Link from "next/link";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { prefetch } from "@/lib/client/poll";
import { fmtCompact, fmtUsdCompact, shortAddr } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import { bigOf, cardBar, type FlashKind, type MarketItem } from "@/lib/starknet/marketGrid";
import { useSnBuyAmount, useSnTradeFlash } from "@/lib/client/snLivePrices";
import { ageOf } from "@/lib/starknet/age";
import { SPARK_H, SPARK_W, sparkPath, sparkPoints, sparkTone, type SparkPt, type SparkTone } from "@/lib/starknet/sparkPath";
import { freshTrade, fxClass, pctLabel, QUICK_BUY_STRK, quickBuyHref, sinceLabel, sparkEnd } from "@/lib/starknet/featuredLive";
import { vetFlagsOf } from "@/lib/starknet/vetBadges";
import { TokenAvatar } from "@/components/TokenAvatar";
import { ArrowRight, CaretDown, CaretUp } from "@/components/icons";
import { StarkpadBadge } from "./StarkpadBadge";
import { LookalikePill } from "./LookalikePill";
import { EcosystemPill } from "./EcosystemPill";
import { LockPill } from "./LockPill";
import { VetBadges } from "./VetBadges";
import { useNow, useReducedMotion, useTick, useTradeCount } from "./featuredFx";
import s from "./featured.module.css";

const href = (token: string) => `/terminal/${token}?chain=starknet`;
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
const count = (n: number | null) => (n === null ? "-" : fmtCompact(n));

// the token page's answer and chart, warmed when the pointer reaches the card (the grid's own copy is in MarketGrid.tsx)
const warmed = new Set<string>();
function warm(token: string) {
  if (warmed.has(token)) return;
  warmed.add(token);
  prefetch(withBase(`/api/terminal/${token}?chain=starknet`), { persist: true });
  prefetch(withBase(`/api/starknet/chart?token=${token}&tf=15m`));
}

/** The featured slot: fixed height (its skeleton in MarketGrid.tsx has the same), so nothing below moves. */
export function FeaturedCard({ i, note, flash: polled, spark, tag, className }: { i: MarketItem; note?: string; flash?: FlashKind; spark?: readonly SparkPt[] | null; /** a promoted token's visible label (lib/starknet/featuredTokens.ts FEATURED_TAG) */ tag?: string; className?: string }) {
  // every landed trade flashes the card green / red (data-sp-trade, lib/starknet/tradeFlash.ts); a big buy also pulses
  // (the stream's own trade decides it while one shows: a sell never reads "Big buy")
  const trade = useSnTradeFlash()(i.token);
  const flash = bigOf(polled, trade, useSnBuyAmount()(i.token));
  const reduced = useReducedMotion();
  const mcap = useTick(i.mcapUsd);
  const ring = useTradeCount(trade);
  const sym = i.symbol || "-";
  return (
    <div className={clsx("relative h-[392px] min-w-0 rounded-2xl transition duration-200 hover:-translate-y-0.5 motion-reduce:hover:translate-y-0 [@media(pointer:coarse)]:h-[404px] lg:h-auto lg:min-h-[392px] lg:[@media(pointer:coarse)]:h-auto lg:[@media(pointer:coarse)]:min-h-[404px]", className)} data-featured-card data-sp-flash={flash === "big" ? flash : undefined} data-sp-trade={trade} data-featured-promoted={tag ? "" : undefined} onMouseEnter={() => warm(i.token)}>
      <BigBuyChip on={flash === "big"} />
      <BuyTag token={i.token} n={trade} />
      {/* the edge: a brand-gradient hairline, and one slow beam of coral light going round it (none under reduced motion) */}
      <span aria-hidden className={clsx("pointer-events-none absolute inset-0 overflow-hidden rounded-2xl", s.edge)} data-featured-edge>{!reduced && <span className={s.beam} />}</span>
      <div className="absolute inset-px flex flex-col overflow-hidden rounded-[15px] bg-[#111130] p-5 sm:p-6">
        <span aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_70%_at_100%_0%,rgba(236,121,107,0.17),transparent_55%),radial-gradient(90%_60%_at_0%_100%,rgba(124,108,240,0.13),transparent_60%)]" />
        <Link prefetch={false} href={href(i.token)} onTouchStart={() => warm(i.token)} aria-label={`${i.name || sym} ($${sym})`} className="relative flex min-h-0 min-w-0 flex-1 flex-col rounded-xl">
          <span className="flex min-w-0 items-center gap-3.5">
            <span className="shrink-0 rounded-[14px] shadow-[0_12px_30px_-12px_rgba(236,121,107,0.75)]">
              <StarkpadBadge on={i.starkpad} size={52} ring="#111130"><TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={52} square /></StarkpadBadge>
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate text-[18px] font-semibold leading-tight text-fg">{i.name || "-"}</span>
                <span className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden" data-card-flags>{tag && <FeaturedTag text={tag} />}<Flags i={i} note={note} /></span>
              </span>
              <span className="mt-1 block truncate text-[12px] leading-4 text-mut"><bdi dir="ltr">${sym}</bdi>{i.quoteSymbol ? <span className="text-mut/70"> / {i.quoteSymbol}</span> : null}</span>
            </span>
          </span>
          <span className="mt-4 flex items-end justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-[11px] font-medium uppercase leading-4 tracking-[0.08em] text-mut">Market cap</span>
              {/* a pushed tick that moves it flashes it green / red for a beat (a still tint under reduced motion) */}
              <span title="Market cap" className={clsx("num mt-1 block truncate font-display text-[34px] font-semibold leading-none tracking-tight text-fg", s[fxClass(mcap.dir, mcap.n, reduced)])} data-hero-mcap>{usd(i.mcapUsd)}</span>
            </span>
            <ChangePill v={i.ch24h} />
          </span>
          {/* recorded prices only; its colour follows the 24 h change beside it, so the two never disagree */}
          <HeroSpark pts={spark} tone={sparkTone(i.ch24h)} ring={ring} reduced={reduced} />
          <span className="mt-3 grid shrink-0 grid-cols-4 divide-x divide-white/[0.06] rounded-xl border border-white/[0.07] bg-white/[0.03] py-2.5" data-hero-stats>
            <Stat k="Vol 24h" v={usd(i.volUsd)} title="Volume in the last 24 hours" />
            <Stat k="Txns 24h" v={count(i.txns)} title="Buys and sells in the last 24 hours" />
            <Stat k="Holders" v={count(i.holders)} title="Wallets holding the token" />
            <AthStat i={i} />
          </span>
        </Link>
        <div className="relative flex shrink-0 items-center gap-2 pt-3">
          {/* quick buys: the token page opens with this many STRK in its swap box; the wallet still confirms there */}
          <span role="group" aria-label={`Quick buy $${sym} with STRK`} className="flex min-w-0 items-center gap-0.5 rounded-xl border border-white/[0.08] bg-white/[0.03] p-1 [@media(pointer:coarse)]:p-0.5" data-quick-buy>
            {QUICK_BUY_STRK.map((a) => (
              <Link key={a} prefetch={false} href={quickBuyHref(i.token, a)} onPointerEnter={() => warm(i.token)} onTouchStart={() => warm(i.token)} aria-label={`Buy $${sym} with ${a} STRK`}
                className="num inline-flex min-h-[30px] items-center rounded-lg px-2.5 text-[12.5px] font-semibold text-fg/85 transition-colors hover:bg-white/[0.08] hover:text-fg [@media(pointer:coarse)]:min-h-[44px]">{a}</Link>
            ))}
            <span aria-hidden className="pe-1.5 ps-1 text-[10.5px] font-semibold uppercase tracking-wide text-mut">STRK</span>
          </span>
          <Link prefetch={false} href={href(i.token)} onTouchStart={() => warm(i.token)} aria-label={`Buy $${sym}`}
            className="ml-auto inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl bg-[#EC796B] px-5 text-[14px] font-bold text-[#1a0b08] shadow-[0_10px_28px_-12px_rgba(236,121,107,0.9)] transition hover:brightness-110 [@media(pointer:coarse)]:min-h-[44px]">Buy<ArrowRight size={15} aria-hidden /></Link>
        </div>
        <p className="num relative mt-2.5 flex shrink-0 items-center justify-between gap-3 text-[11px] leading-4 text-mut">
          <span className="truncate">{shortAddr(i.token)} · {ageOf(i.createdAt)}</span>
          <LastTrade at={i.lastTradeAt} ring={ring} reduced={reduced} />
        </p>
      </div>
    </div>
  );
}

/** A promoted token's label (it is a promotion, never a rank): the same pill as Official, outlined. */
function FeaturedTag({ text }: { text: string }) {
  return <span className="shrink-0 rounded-full px-1.5 py-px text-[9px] font-bold uppercase text-[#EC796B] ring-1 ring-inset ring-[#EC796B]/50" title="Promoted on STARKPad" data-featured-tag>{text}</span>;
}

/** The 24 h change as a pill with a caret (colour is never the only cue); unknown reads "-". */
function ChangePill({ v }: { v: number | null }) {
  const flat = v === null || Math.abs(v) < 0.05;
  const up = !flat && (v as number) > 0;
  return (
    <span dir="ltr" title="24h change" className={clsx("num mb-0.5 inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[13px] font-semibold leading-5 ring-1 ring-inset", flat ? "bg-white/[0.05] text-mut ring-white/10" : up ? "bg-up/10 text-up ring-up/20" : "bg-down/10 text-down ring-down/25")} data-hero-change>
      {!flat && (up ? <CaretUp size={13} aria-hidden /> : <CaretDown size={13} aria-hidden />)}
      {fmtChange(v === null ? null : Math.round(v * 10) / 10)}
      <span className="text-[10.5px] font-medium">24h</span>
    </span>
  );
}

function Stat({ k, v, title }: { k: string; v: string; title?: string }) {
  return (
    <span className="flex min-w-0 flex-col items-center px-1.5 text-center" title={title}>
      <span className="text-[10.5px] font-medium uppercase leading-4 tracking-[0.06em] text-mut">{k}</span>
      <span className="num mt-1 max-w-full truncate text-[14px] font-semibold leading-5 text-fg">{v}</span>
    </span>
  );
}

/** The recorded-ATH share (the curve's progress while on the curve), with a thin bar under it; unknown: "-", no bar. */
function AthStat({ i }: { i: MarketItem }) {
  const b = cardBar(i);
  const title = b.kind === "curve" ? "Bonding-curve progress to graduation" : `Last price vs the highest price in the recorded history STARKPad holds for this token${i.athMcapUsd !== null ? ` (ATH market cap ${usd(i.athMcapUsd)})` : ""}`;
  return (
    <span className="relative flex min-w-0 flex-col items-center px-1.5 text-center" title={title} data-market-bar={b.kind}>
      <span className="text-[10.5px] font-medium uppercase leading-4 tracking-[0.06em] text-mut">{b.kind === "curve" ? "Curve" : "Of ATH"}</span>
      <span className="num mt-1 text-[14px] font-semibold leading-5 text-fg">{pctLabel(b.pct)}</span>
      {b.pct !== null && (
        <span aria-hidden className="absolute -bottom-1.5 left-1/2 block h-[3px] w-10 -translate-x-1/2 overflow-hidden rounded-full bg-white/[0.08]">
          <span className="block h-full rounded-full bg-[#EC796B]" style={{ width: `${Math.max(2, Math.min(100, b.pct))}%` }} />
        </span>
      )}
    </span>
  );
}

const TONE: Record<SparkTone, string> = { up: "text-up", down: "text-down", flat: "text-fg/45", brand: "text-[#EC796B]" };

/** The recorded price line, larger: a gradient fill, drawn in left to right when its points first arrive, and a dot on
 *  its last point that rings once per landed trade (`ring` counts them). Fewer than two points: a dashed hairline. It
 *  takes the card's spare height (flex-1), so the card's fixed height never overflows. Memoised on its points. */
const HeroSpark = memo(function HeroSpark({ pts, tone, ring, reduced }: { pts: readonly SparkPt[] | null | undefined; tone: SparkTone; ring: number; reduced: boolean }) {
  const id = useId();
  const use = sparkPoints(pts);
  const box = "relative mt-3 block min-h-[40px] flex-1";
  if (!use) {
    return (
      <span className={clsx(box, "text-fg/20")} data-hero-spark="none">
        <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden className="absolute inset-0 h-full w-full">
          <path d={`M0,${SPARK_H / 2}L${SPARK_W},${SPARK_H / 2}`} fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
        </svg>
      </span>
    );
  }
  const { line, area } = sparkPath(use);
  const end = sparkEnd(line, SPARK_W, SPARK_H);
  return (
    <span className={clsx(box, TONE[tone])} data-hero-spark={tone}>
      <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden className={clsx("absolute inset-0 h-full w-full overflow-visible", !reduced && s.draw)}>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.34" />
            <stop offset="0.65" stopColor="currentColor" stopOpacity="0.07" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${id})`} stroke="none" />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      {end && (
        <span aria-hidden className={clsx("absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current shadow-[0_0_0_3px_#111130]", !reduced && s.dotIn)} style={{ left: `${end.x}%`, top: `${end.y}%` }} data-hero-dot>
          {ring > 0 && !reduced && <span key={ring} className={clsx("absolute inset-0 rounded-full bg-current", s.ping)} />}
        </span>
      )}
    </span>
  );
});

/** "Last trade 12s ago" from the card's last landed trade (the board, then each pushed tick); the dot is green while
 *  that trade is recent and rings once per landed trade. Unknown reads "-". */
function LastTrade({ at, ring, reduced }: { at: number | null; ring: number; reduced: boolean }) {
  const now = useNow(5_000);
  return (
    <span className="flex shrink-0 items-center gap-1.5" title="The last landed trade" data-last-trade>
      <span aria-hidden className="relative grid h-2 w-2 place-items-center">
        <span className={clsx("h-1.5 w-1.5 rounded-full", freshTrade(at, now) ? "bg-[#3ee08f]" : "bg-fg/30")} />
        {ring > 0 && !reduced && <span key={ring} className={clsx("absolute inset-0 rounded-full bg-[#3ee08f]", s.ping)} />}
      </span>
      <span suppressHydrationWarning>Last trade {sinceLabel(at, now)}</span>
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
