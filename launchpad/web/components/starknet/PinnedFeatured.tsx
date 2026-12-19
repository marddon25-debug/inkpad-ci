// The pinned "Featured" block above Discover's ranked lists on every device (grid cards, list rows and the phone
// list): $STARKPAD, then the promoted tokens (lib/starknet/featuredTokens.ts PINNED_FEATURED), coral-lit, labelled
// "Featured", NO rank number. A promotion, not a rank: they also keep their honest place in the ranked list below when
// they qualify. Figures are the board's (live ticks applied by the caller); unknown reads "-".
import Link from "next/link";
import clsx from "clsx";
import { fmtUsdCompact } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import { FEATURED_TAG } from "@/lib/starknet/featuredTokens";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Star } from "@/components/icons";
import { EcosystemPill } from "./EcosystemPill";

export interface PinnedItem { token: string; symbol: string; name: string; logo?: string; mcapUsd: number | null; volUsd: number | null; ch24h: number | null; official?: boolean }
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
/** the most cards in the one row; more than this would not fit a 320 px phone */
export const PINNED_COLS_MAX = 3;

/** Owner 2026-12-19: "make them fit side by side for all devices" and "really highlighted": ONE row of up to three
 *  cards at every width (never a second line), each a coral-lit card. Below xl a card stacks (logo + name, tags,
 *  market cap + change), and on a phone the logo sits above the name, so three fit a 320 px phone; from xl it is one line with the 24h volume too. */
export function PinnedFeatured({ items, onWarm, className }: { items: readonly PinnedItem[]; onWarm?: (token: string) => void; className?: string }) {
  if (!items.length) return null;
  const shown = items.slice(0, PINNED_COLS_MAX);
  return (
    <section aria-label="Featured" className={clsx("rounded-2xl border border-[#EC796B]/60 bg-gradient-to-b from-[#EC796B]/[0.10] to-[#EC796B]/[0.03] p-1.5 shadow-[0_0_28px_-10px_rgba(236,121,107,0.7)] sm:p-2", className)} data-pinned-featured>
      <p className="flex items-center gap-1.5 px-1.5 pb-1.5 text-[11px] font-bold uppercase tracking-wide text-[#EC796B]"><Star size={12} aria-hidden />{FEATURED_TAG}</p>
      <ul className="grid gap-1.5 sm:gap-2" style={{ gridTemplateColumns: `repeat(${shown.length}, minmax(0, 1fr))` }} data-pinned-cols={shown.length}>
        {shown.map((i) => {
          const ch = i.ch24h;
          const flat = ch === null || Math.abs(ch) < 0.05;
          const tags = (<>
            {i.official && <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
            <EcosystemPill token={i.token} className="max-sm:!px-1 max-sm:!text-[8px] sm:!text-[9px]" />
          </>);
          return (
            <li key={i.token} className="min-w-0">
              <Link prefetch={false} href={`/terminal/${i.token}?chain=starknet`} onMouseEnter={() => onWarm?.(i.token)} onTouchStart={() => onWarm?.(i.token)}
                aria-label={`${i.name || i.symbol} ($${i.symbol}), featured`} data-pinned-row
                className="flex h-full min-h-[56px] min-w-0 flex-col gap-1.5 rounded-xl border border-[#EC796B]/55 bg-gradient-to-br from-[#EC796B]/[0.18] via-[#EC796B]/[0.06] to-white/[0.02] p-2 transition hover:-translate-y-px hover:border-[#EC796B] hover:from-[#EC796B]/[0.26] motion-reduce:hover:translate-y-0 xl:flex-row xl:items-center xl:gap-3 xl:px-3">
                <span className="flex min-w-0 flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:gap-2 xl:flex-1 xl:gap-3">
                  <TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={32} square />
                  <span className="w-full min-w-0 sm:w-auto sm:flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[13px] font-bold leading-5 text-fg sm:text-[14.5px]">{i.name || i.symbol || "-"}</span>
                      <span className="hidden shrink-0 items-center gap-1.5 xl:flex">{tags}</span>
                    </span>
                    <span className="num hidden truncate text-[12px] leading-4 text-mut sm:block" dir="ltr"><bdi>${i.symbol || "-"}</bdi><span className="hidden xl:inline"> · Mkt cap {usd(i.mcapUsd)} · Vol 24h {usd(i.volUsd)}</span></span>
                  </span>
                </span>
                {/* the stacked card only: the tags on their own line, then market cap and the change */}
                <span className="flex min-h-[18px] min-w-0 flex-wrap items-center gap-1 xl:hidden">{tags}</span>
                <span className="mt-auto flex min-w-0 flex-col items-start gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-1 xl:mt-0 xl:shrink-0">
                  <span className="num truncate text-[11px] text-mut sm:text-[12px] xl:hidden" title="Market cap">MC {usd(i.mcapUsd)}</span>
                  <span dir="ltr" title="24h change" className={clsx("num shrink-0 text-[12.5px] font-bold xl:text-[13.5px]", flat ? "text-mut" : (ch as number) > 0 ? "text-up" : "text-down")}>{fmtChange(ch === null ? null : Math.round(ch * 10) / 10)}</span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The small "How Trending works" marker: the honest explanation as its tooltip (lib/starknet/trendingScore.ts). */
export function TrendingHow({ text, className }: { text: string; className?: string }) {
  return (
    <span tabIndex={0} title={text} aria-label={text} className={clsx("inline-flex cursor-help items-center gap-1 rounded-full px-1.5 text-[11px] text-mut underline decoration-dotted underline-offset-2 hover:text-fg focus:text-fg focus:outline-none", className)} data-trending-how>
      How Trending works
    </span>
  );
}
