"use client";
// Discover on a phone (owner 2026-12-12: "for phone .. just make sure all optimized", in STARKPad's own colours): one
// compact row per token instead of the card grid, under 768 px only (components/starknet/MarketGrid.tsx mounts it;
// tablets and desktop keep the grid). A row: logo with a small Starknet badge; name; MC, 24 h volume and where it
// trades; a small 24 h price line (recorded prices only, none drawn when there are fewer than two); price and 24 h
// change on the right. Filter chips scroll sideways; the button on their left opens Status, Sort and Pair. The
// promoted tokens ($STARKPAD and lib/starknet/featuredTokens.ts) sit above the list in a coral-edged row tagged
// "Featured", with no rank; the ranked list keeps its organic order. 30 rows a page. Everything comes from the board
// MarketGrid already polls (no per-row request); unknown reads "-". Rules: lib/starknet/phoneBoard.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { fmtPrice, fmtUsdCompact } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import { gridView, holdOrder, MARKET_SORTS, MARKET_STATUSES, type MarketItem, type MarketSection, type MarketSort, type MarketStatusFilter } from "@/lib/starknet/marketGrid";
import { graduatingOrder } from "@/lib/starknet/marketList";
import { changeTone, heatingUp, PHONE_CHIPS, PHONE_PAGE, phoneChipOf, sourceLabel, spark24h, type PhoneChip } from "@/lib/starknet/phoneBoard";
import { FEATURED_TAG } from "@/lib/starknet/featuredTokens";
import { lookalikeOf } from "@/lib/starknet/lookalike";
import { vetBadgesOn, vetFlagsOf } from "@/lib/starknet/vetBadges";
import { sparkTone, type SparkPt } from "@/lib/starknet/sparkPath";
import { useSnTradeFlash } from "@/lib/client/snLivePrices";
import { TokenAvatar } from "@/components/TokenAvatar";
import { ChainLogo } from "@/components/ChainLogo";
import { Skeleton } from "@/components/ui";
import { Layers, Sliders } from "@/components/icons";
import { SpSelect } from "@/components/SpSelect";
import { LookalikePill } from "./LookalikePill";
import { LockPill } from "./LockPill";
import { EcosystemPill } from "./EcosystemPill";
import { PinnedFeatured, TrendingHow } from "./PinnedFeatured";
import { TRENDING_HOW } from "@/lib/starknet/trendingScore";
import { SparkArea } from "./SparkArea";

const href = (token: string) => `/terminal/${token}?chain=starknet`;
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
const STATUS_OPTS = MARKET_STATUSES.map((s) => ({ v: s.k, label: s.label }));
const SORT_OPTS = MARKET_SORTS.map((s) => ({ v: s.k, label: s.label }));
const ROW_H = "h-[64px]";

export interface PhoneBoardProps {
  /** the board's items (live figures applied); null = not read yet */
  items: MarketItem[] | null;
  /** the promoted rows above the list ($STARKPAD, then featuredTokens.ts), live figures applied */
  pins: MarketItem[];
  priceOf: (token: string) => number | null;
  ch1hOf: (token: string) => number | null;
  sparkOf: (token: string) => readonly SparkPt[] | undefined;
  q: string;
  quote: string; onQuote: (q: string) => void; quotes: string[]; quoteLogo: Map<string, { logo?: string; address?: string; label: string }>;
  status: MarketStatusFilter; onStatus: (s: MarketStatusFilter) => void;
  sort: MarketSort; onSort: (s: MarketSort) => void;
  section: MarketSection | "tek"; onSection: (s: MarketSection | "tek") => void;
  watch: ReadonlySet<string>;
  /** the tokens on screen (MarketGrid subscribes their live prices and fetches the price lines the board cut) */
  onVisible: (tokens: string) => void;
  onWarm?: (token: string) => void;
  /** the "STARKs Ecosystem" chip's panel */
  tek: React.ReactNode;
  ownUnread?: boolean;
  className?: string;
}

export function PhoneBoard(p: PhoneBoardProps) {
  const { items, pins, q, quote, status, sort, section, watch } = p;
  const [heat, setHeat] = useState(false);
  const [panel, setPanel] = useState(false);
  const [shown, setShown] = useState(PHONE_PAGE);
  const chip = phoneChipOf(status, sort, section, heat);
  const fkey = `${q}|${quote}|${status}|${sort}|${section}|${heat}|${watch.size}`;
  useEffect(() => { setShown(PHONE_PAGE); }, [fkey]);
  const pick = (k: PhoneChip) => {
    const c = PHONE_CHIPS.find((x) => x.k === k);
    if (!c) return;
    p.onStatus(c.status); p.onSort(c.sort); p.onSection(c.section); setHeat(!!c.heat);
  };

  // the order holds while a finger is on the list (and 2 s after): a poll never reshuffles rows under a tap
  const [held, setHeld] = useState(false);
  const resume = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (resume.current) clearTimeout(resume.current); }, []);
  const touch = (down: boolean) => {
    if (resume.current) clearTimeout(resume.current);
    if (down) setHeld(true); else resume.current = setTimeout(() => setHeld(false), 2_000);
  };
  const last = useRef<{ key: string; list: MarketItem[] } | null>(null);
  const list = useMemo(() => {
    if (!items) return null;
    const base = gridView(items, { q, quote, status, sort, section: section === "tek" ? "all" : section, watch });
    const fresh = heat ? heatingUp(base, p.ch1hOf) : chip === "graduating" ? graduatingOrder(base) : base;
    const out = held && last.current && last.current.key === fkey ? holdOrder(last.current.list, fresh) : fresh;
    last.current = { key: fkey, list: out };
    return out;
  }, [items, q, quote, status, sort, section, watch, heat, chip, held, fkey, p.ch1hOf]);
  const page = useMemo(() => (list ? list.slice(0, shown) : null), [list, shown]);
  const showPins = !q.trim() && section !== "tek" && section !== "watchlist" && pins.length > 0;
  const visible = useMemo(() => [...(showPins ? pins : []), ...(page ?? [])].map((i) => i.token).join(","), [showPins, pins, page]);
  const { onVisible } = p;
  useEffect(() => { onVisible(visible); }, [visible, onVisible]);

  const chips = PHONE_CHIPS.filter((c) => c.k !== "watchlist" || watch.size > 0 || section === "watchlist");
  const empty = section === "watchlist" ? "Star a token to keep it here." : q.trim() ? `No token matches "${q.trim()}".` : heat ? "Nothing is heating up right now." : "Nothing matches these filters.";

  return (
    <div className={clsx("space-y-3", p.className)} data-phone-board>
      {/* the chips, one sideways-scrolling row; the button on the left opens the board's Status / Sort / Pair filters */}
      <div className="-mx-1 flex items-center gap-1.5">
        <button type="button" onClick={() => setPanel((o) => !o)} aria-expanded={panel} aria-controls="sp-phone-filters" aria-label="Filters: status, sort and pair"
          className={clsx("grid h-11 w-11 shrink-0 place-items-center rounded-xl border transition-colors", panel || chip === null || quote !== "all" ? "border-[#EC796B]/50 bg-[#EC796B]/10 text-[#EC796B]" : "border-white/[0.08] bg-white/[0.03] text-fg/80")} data-phone-filter>
          <Sliders size={18} />
        </button>
        <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="group" aria-label="Lists" data-phone-chips>
          {chips.map((c) => (
            <button key={c.k} type="button" aria-pressed={chip === c.k} title={c.hint} onClick={() => pick(c.k)} data-phone-chip={c.k}
              className={clsx("h-11 shrink-0 whitespace-nowrap rounded-full px-3.5 text-[13px] font-semibold transition-colors", chip === c.k ? "bg-[#EC796B] text-[#1a0b08]" : "bg-white/[0.05] text-fg/80 active:bg-white/[0.09]")}>
              {c.label}
            </button>
          ))}
        </div>
      </div>
      {panel && (
        <div id="sp-phone-filters" className="space-y-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3" data-phone-panel>
          <div className="flex flex-wrap gap-2">
            <SpSelect label="Status" prefix={status === "all" ? "Status:" : undefined} value={status} options={STATUS_OPTS} onChange={(v) => { p.onStatus(v); setHeat(false); }} />
            <SpSelect label="Sort" value={sort} options={SORT_OPTS} onChange={(v) => { p.onSort(v); setHeat(false); }} />
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Pair">
            {p.quotes.map((c) => (
              <button key={c} type="button" aria-pressed={quote === c} onClick={() => p.onQuote(c)}
                className={clsx("inline-flex h-11 items-center gap-1.5 rounded-full text-[12px] font-semibold", c === "all" ? "px-3.5" : "pl-2 pr-3.5", quote === c ? "bg-white/[0.12] text-fg" : "bg-white/[0.04] text-mut")}>
                {c === "all" ? <Layers size={14} /> : <TokenAvatar src={p.quoteLogo.get(c)?.logo} symbol={c} address={p.quoteLogo.get(c)?.address} size={20} />}
                {c === "all" ? "All pairs" : p.quoteLogo.get(c)?.label ?? c}
              </button>
            ))}
          </div>
        </div>
      )}
      {p.ownUnread && <p role="status" className="text-[11px] text-mut">STARKPad&apos;s own launch list couldn&apos;t be read right now. Retrying.</p>}

      {section === "tek" ? p.tek : (<>
        {showPins && (
          <div className="-mx-2" data-phone-pins>
            {/* owner 2026-12-19: the featured tokens side by side on every device, lit (PinnedFeatured.tsx) */}
            <PinnedFeatured items={pins} onWarm={p.onWarm} />
          </div>
        )}
        <p className="num flex items-center justify-between text-[12px] leading-5 text-mut" data-phone-count>
          <span className="flex items-center gap-1.5"><span>{list ? `${list.length} tokens` : "-"}</span>{sort === "trending" && !heat && <TrendingHow text={TRENDING_HOW} className="!px-0" />}</span>
          <span className="flex gap-2"><span className="w-10 text-center min-[380px]:w-12">24h</span><span className="w-[76px] text-right">Price · 24h</span></span>
        </p>
        <div onTouchStart={() => touch(true)} onTouchEnd={() => touch(false)} onTouchCancel={() => touch(false)}>
          {page === null ? (
            <ul aria-busy="true" className="-mx-2 space-y-1">{Array.from({ length: 10 }, (_, n) => <li key={n}><Skeleton className={clsx(ROW_H, "w-full rounded-xl")} /></li>)}</ul>
          ) : page.length === 0 ? (
            <p className="py-10 text-center text-sm text-mut">{empty}</p>
          ) : (
            <ol aria-label="Tokens" className="-mx-2 space-y-1" data-phone-list>
              {page.map((i, n) => <Row key={i.token} i={i} rank={n + 1} price={p.priceOf(i.token)} spark={p.sparkOf(i.token)} onWarm={p.onWarm} />)}
            </ol>
          )}
        </div>
        {list && page && list.length > page.length && (
          <div className="text-center"><button type="button" onClick={() => setShown((n) => n + PHONE_PAGE)} className="btn-ghost min-h-[44px] w-full !text-[13px]">Show more <span className="num text-mut">({list.length - page.length})</span></button></div>
        )}
      </>)}
    </div>
  );
}

/** One token: a fixed 64 px row, the whole row a link to its terminal page. `rank` null = a promoted ("Featured") row. */
function Row({ i, rank, price, spark, onWarm }: { i: MarketItem; rank: number | null; price: number | null; spark?: readonly SparkPt[]; onWarm?: (t: string) => void }) {
  const trade = useSnTradeFlash()(i.token);
  const pts = useMemo(() => spark24h(spark), [spark]);
  const tone = changeTone(i.ch24h);
  const r = { token: i.token, symbol: i.symbol, name: i.name, official: i.official };
  const vetted = vetBadgesOn(i.vetted, { ...vetFlagsOf(i), ...(lookalikeOf(r) ? { lookalike: true } : {}) });
  const featured = rank === null;
  return (
    <li>
      <Link prefetch={false} href={href(i.token)} onTouchStart={() => onWarm?.(i.token)} data-sp-trade={trade} data-phone-row={featured ? "featured" : "ranked"}
        aria-label={`${i.name || i.symbol} ($${i.symbol})${featured ? ", featured" : ""}`}
        className={clsx("flex items-center gap-2 rounded-xl px-2 transition-colors", ROW_H, featured ? "border border-[#EC796B]/40 bg-[#EC796B]/[0.06]" : "active:bg-white/[0.06]")}>
        {!featured && <span className="num w-5 shrink-0 text-center text-[11px] text-mut" data-phone-rank>{rank}</span>}
        <span className="relative shrink-0">
          <TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={36} square />
          <span className="absolute -bottom-1 -right-1 grid place-items-center overflow-hidden rounded-full ring-2 ring-[#070727]" title="Starknet">
            <ChainLogo chainKey="starknet" label="Starknet" size={14} shape="coin" />
          </span>
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-[18px] text-fg">{i.name || i.symbol || "-"}</span>
            <LookalikePill r={r} className="!text-[11px]" />
            <LockPill lock={i.lpLock} className="!text-[11px]" />
          </span>
          <span className="num block truncate text-[11.5px] leading-4 text-mut" title="Market cap">Mkt cap {usd(i.mcapUsd)}</span>
          {/* the labels that need no room beside the name (Featured = a promotion, Official, Vetted), the 24h volume, then
              where it trades. One line that wraps and hides its overflow: an item that does not fit whole at this
              width is dropped whole, never cut mid-value or mid-word. First in the row = last to go. */}
          <span className="flex h-4 min-w-0 flex-wrap items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-[11px] leading-4 text-mut/80" data-phone-tags>
            {featured && <span className="shrink-0 rounded-full px-1.5 font-bold text-[#EC796B] ring-1 ring-inset ring-[#EC796B]/50" title="Promoted on STARKPad">{FEATURED_TAG}</span>}
            {i.official && <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 font-bold text-[#1a0b08]">Official</span>}
            {vetted && <span className="shrink-0 font-semibold text-[#EC796B]">Vetted</span>}
            <span className="num shrink-0 text-[11.5px] text-mut" title="24h volume">24h vol {usd(i.volUsd)}</span>
            <EcosystemPill token={i.token} className="!py-0 !text-[11px]" />
            <span className="shrink-0">{sourceLabel(i)}</span>
          </span>
        </span>
        {/* the last 24 h of recorded prices; nothing drawn when there are fewer than two points (never a made-up line) */}
        <span className="h-6 w-10 shrink-0 min-[380px]:w-12" title="Last 24h" data-phone-spark={pts ? "on" : "none"}>
          {pts && <SparkArea pts={pts} tone={sparkTone(i.ch24h)} fill={false} className="h-6" />}
        </span>
        <span className="flex w-[76px] shrink-0 flex-col items-end">
          <span dir="ltr" className="num max-w-full truncate text-[13.5px] font-semibold leading-5 text-fg" title="Price">{price !== null && price > 0 ? `$${fmtPrice(price)}` : "-"}</span>
          <span dir="ltr" className={clsx("num text-[12px] font-semibold leading-4", tone === "up" ? "text-up" : tone === "down" ? "text-down" : "text-mut")} title="24h change" data-phone-chg>{fmtChange(i.ch24h === null ? null : Math.round(i.ch24h * 10) / 10)}</span>
        </span>
      </Link>
    </li>
  );
}
