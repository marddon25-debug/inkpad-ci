// The pinned "Featured" block above Discover's ranked lists on desktop and tablet (grid cards, list rows; the phone
// list has its own rows in PhoneBoard.tsx): $STARKPAD, then STARKPerps (lib/starknet/featuredTokens.ts PINNED_FEATURED),
// coral border, labelled "Featured", NO rank number. A promotion, not a rank: both also keep their honest place in the
// ranked list below when they qualify. Figures are the board's (live ticks applied by the caller); unknown reads "-".
import Link from "next/link";
import clsx from "clsx";
import { fmtUsdCompact } from "@/lib/format";
import { fmtChange } from "@/lib/terminalSearch";
import { FEATURED_TAG } from "@/lib/starknet/featuredTokens";
import { TokenAvatar } from "@/components/TokenAvatar";
import { EcosystemPill } from "./EcosystemPill";

export interface PinnedItem { token: string; symbol: string; name: string; logo?: string; mcapUsd: number | null; volUsd: number | null; ch24h: number | null; official?: boolean }
const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));

export function PinnedFeatured({ items, onWarm, className }: { items: readonly PinnedItem[]; onWarm?: (token: string) => void; className?: string }) {
  if (!items.length) return null;
  return (
    <section aria-label="Featured" className={clsx("rounded-2xl border border-[#EC796B]/45 bg-[#EC796B]/[0.04] p-2", className)} data-pinned-featured>
      <p className="px-1.5 pb-1.5 text-[11px] font-bold uppercase tracking-wide text-[#EC796B]">{FEATURED_TAG}</p>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {items.map((i) => {
          const ch = i.ch24h;
          const flat = ch === null || Math.abs(ch) < 0.05;
          return (
            <li key={i.token} className="min-w-0">
              <Link prefetch={false} href={`/terminal/${i.token}?chain=starknet`} onMouseEnter={() => onWarm?.(i.token)} onTouchStart={() => onWarm?.(i.token)}
                aria-label={`${i.name || i.symbol} ($${i.symbol}), featured`} data-pinned-row
                className="flex min-h-[56px] min-w-0 items-center gap-3 rounded-xl border border-[#EC796B]/30 bg-white/[0.02] px-3 py-2 transition-colors hover:bg-[#EC796B]/[0.08]">
                <TokenAvatar src={i.logo} symbol={i.symbol} address={i.token} size={36} square />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[14px] font-semibold leading-5 text-fg">{i.name || i.symbol || "-"}</span>
                    {i.official && <span className="shrink-0 rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
                    <EcosystemPill token={i.token} />
                  </span>
                  <span className="num block truncate text-[12px] leading-4 text-mut" dir="ltr"><bdi>${i.symbol || "-"}</bdi> · Mkt cap {usd(i.mcapUsd)} · Vol 24h {usd(i.volUsd)}</span>
                </span>
                <span dir="ltr" title="24h change" className={clsx("num shrink-0 text-[12.5px] font-semibold", flat ? "text-mut" : (ch as number) > 0 ? "text-up" : "text-down")}>{fmtChange(ch === null ? null : Math.round(ch * 10) / 10)}</span>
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
