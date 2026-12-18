"use client";
// STARKPad's dense market list (Discover's default view, 2026-12-08): one fixed-height row per token, the whole row a
// link to its terminal page, a facts line under the name, market cap and 24h change on every width, volume and holders
// in their own columns from md up (inside the facts line on a phone). 25 rows a page, so the page never holds a long
// list. Rules: lib/starknet/marketList.ts. Numbers are landed trades only; unknown reads "-".
// Nothing here moves when a price ticks: rows and number columns have fixed sizes and tabular digits; a landed trade
// tints the row (data-sp-trade: opacity only, with its own reduced-motion rule in globals.css).
import Link from "next/link";
import clsx from "clsx";
import { fmtCompact, fmtUsdCompact } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import { bigOf, tokenKey, type FlashKind, type MarketItem } from "@/lib/starknet/marketGrid";
import { factsLine, listRange, type FactsFmt, type ListPage } from "@/lib/starknet/marketList";
import { useSnBuyAmount, useSnTradeFlash } from "@/lib/client/snLivePrices";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Skeleton } from "@/components/ui";
import { Star } from "@/components/icons";
import { StarkpadBadge } from "./StarkpadBadge";
import { LookalikePill } from "./LookalikePill";
import { LockPill } from "./LockPill";
import { EcosystemPill } from "./EcosystemPill";
import { ageOf } from "@/lib/starknet/age";

import { SparkArea } from "./SparkArea";
import { sparkTone, type SparkPt } from "@/lib/starknet/sparkPath";

const href = (token: string) => `/terminal/${token}?chain=starknet`;
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
const FMT: FactsFmt = { usd: fmtUsdCompact, count: fmtCompact, age: (ms) => ageOf(ms) };
/** one row's height: 60 px, 68 px on touch screens (LIST_ROW_PX / LIST_ROW_TOUCH_PX) */
const ROW_H = "h-[60px] [@media(pointer:coarse)]:h-[68px]";
/** room kept on the right of the link for the star (a 44 px target on touch screens) */
const STAR_ROOM = "pr-11 [@media(pointer:coarse)]:pr-12";
/** the price line's column: from lg up only (a phone and a tablet keep the facts line) */
const SPARK_COL = "hidden w-[96px] shrink-0 lg:block";
const PAGER_BTN = "btn-ghost min-h-[40px] !px-4 !text-[13px] disabled:opacity-40 [@media(pointer:coarse)]:min-h-[44px]";

export function MarketList({ page, pager, onPage, watch, toggle, flashes, empty, skeletons = 10, warm, sparkOf }: {
  page: MarketItem[] | null; pager: ListPage; onPage: (p: number) => void; watch: ReadonlySet<string>; toggle: (t: string) => void;
  flashes: Map<string, FlashKind>; empty: string; skeletons?: number; warm?: (token: string) => void;
  /** a token's recorded price history for its line (from lg up); none = a dashed hairline */
  sparkOf?: (token: string) => readonly SparkPt[] | undefined;
}) {
  if (page === null) return <div className="space-y-1.5" data-market-list="loading">{Array.from({ length: skeletons }, (_, i) => <Skeleton key={i} className={clsx(ROW_H, "w-full rounded-xl")} />)}</div>;
  if (!page.length) return <p className="py-10 text-center text-sm text-mut">{empty}</p>;
  // a new page starts at the top of the list (instant under reduced motion)
  const go = (p: number, el: HTMLElement) => {
    onPage(p);
    const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.closest("[data-market-list]")?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
  };
  return (
    <div data-market-list className="scroll-mt-24">
      <div className={clsx("hidden items-center gap-3 px-3 pb-2 text-[11px] font-medium uppercase tracking-wide text-mut/80 md:flex", STAR_ROOM)} aria-hidden>
        <span className="min-w-0 flex-1">Token</span>
        <span className={SPARK_COL} />
        <span className="w-[88px] text-right">Vol 24h</span>
        <span className="w-[72px] text-right">Holders</span>
        <span className="w-[96px] text-right">Market cap</span>
        <span className="w-[68px] text-right">24h</span>
      </div>
      {/* one panel, hairlines between rows (owner 2026-12-08: easy on the eyes; no box per row) */}
      <ul className="divide-y divide-white/[0.05] rounded-2xl border border-white/[0.06] bg-white/[0.015]" data-market-rows>
        {page.map((i) => <Row key={i.token} i={i} starred={watch.has(tokenKey(i.token))} onStar={() => toggle(i.token)} big={flashes.get(tokenKey(i.token)) === "big"} warm={warm} spark={sparkOf?.(i.token)} />)}
      </ul>
      {pager.pages > 1 && (
        <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3" data-market-pager>
          <button type="button" disabled={pager.page <= 0} onClick={(e) => go(pager.page - 1, e.currentTarget)} className={PAGER_BTN}>Previous</button>
          <span className="num text-[12px] text-mut" aria-live="polite">{listRange(pager)}</span>
          <button type="button" disabled={pager.page >= pager.pages - 1} onClick={(e) => go(pager.page + 1, e.currentTarget)} className={PAGER_BTN}>Next</button>
        </nav>
      )}
    </div>
  );
}

function Row({ i, starred, onStar, big: polledBig, warm, spark }: { i: MarketItem; starred: boolean; onStar: () => void; big: boolean; warm?: (token: string) => void; spark?: readonly SparkPt[] }) {
  const trade = useSnTradeFlash()(i.token);
  // the stream's own trade decides the big-buy pulse while one shows (a sell never pulses green)
  const big = bigOf(polledBig ? "big" : undefined, trade, useSnBuyAmount()(i.token)) === "big";
  const r = { token: i.token, symbol: i.symbol, name: i.name, official: i.official };
  const ch = i.ch24h;
  return (
    <li className={clsx("relative min-w-0 first:rounded-t-[15px] last:rounded-b-[15px]", ROW_H)} data-market-row data-sp-trade={trade} data-sp-flash={big ? "big" : undefined} onMouseEnter={warm ? () => warm(i.token) : undefined}>
      <Link prefetch={false} href={href(i.token)} onTouchStart={warm ? () => warm(i.token) : undefined} aria-label={`${i.name || "-"} ($${i.symbol || "-"})`}
        className={clsx("flex h-full min-w-0 items-center gap-3 rounded-[inherit] pl-3 transition-colors duration-150 hover:bg-white/[0.04]", STAR_ROOM)}>
        <StarkpadBadge on={i.starkpad} size={36}><TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={36} square /></StarkpadBadge>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-fg">{i.name || "-"}</span>
            {i.official && <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
            <LookalikePill r={r} />
            <EcosystemPill token={i.token} />
            <LockPill lock={i.lpLock} />
          </span>
          {/* the facts line: with volume and holders on a phone, without them where they have their own columns */}
          <span className="num block truncate text-[12px] leading-5 text-mut md:hidden" data-market-facts dir="ltr">{factsLine(i, FMT, true)}</span>
          <span className="num hidden truncate text-[12px] leading-5 text-mut md:block" data-market-facts="wide" dir="ltr">{factsLine(i, FMT, false)}</span>
        </span>
        {/* the column is a wrapper: SparkArea is "block w-full" itself, so the column's own width and "hidden" on the svg
            lost to those (measured on the staged build at 1024 px: the line filled the row and pushed the figures out) */}
        <span className={SPARK_COL}><SparkArea pts={spark} tone={sparkTone(ch)} fill={false} className="h-7" /></span>
        <span className="num hidden w-[88px] shrink-0 text-right text-[13px] text-fg/85 md:block">{usd(i.volUsd)}</span>
        <span className="num hidden w-[72px] shrink-0 text-right text-[13px] text-fg/85 md:block">{i.holders === null ? "-" : fmtCompact(i.holders)}</span>
        <span className="flex shrink-0 flex-col items-end md:contents">
          <span className="num w-[84px] truncate text-right text-[14px] font-semibold leading-5 text-fg md:w-[96px]">{usd(i.mcapUsd)}</span>
          <span dir="ltr" className={clsx("num w-[84px] truncate text-right text-[12.5px] font-semibold leading-5 md:w-[68px]", ch === null || Math.abs(ch) < 0.05 ? "text-mut" : ch > 0 ? "text-up" : "text-down")}>{fmtChange(ch === null ? null : Math.round(ch * 10) / 10)}</span>
        </span>
      </Link>
      <button type="button" onClick={onStar} aria-pressed={starred} aria-label={starred ? `Remove ${i.symbol} from watchlist` : `Add ${i.symbol} to watchlist`}
        className={clsx("absolute right-1 top-1/2 z-[2] grid h-9 w-9 -translate-y-1/2 place-items-center rounded-lg hover:bg-white/[0.06] [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11", starred ? "text-[#F2C94C]" : "text-mut")}>
        <Star size={16} />
      </button>
    </li>
  );
}
