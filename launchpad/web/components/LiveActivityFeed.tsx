"use client";
// Live activity feed (pump.fun "trenches" tape): the newest BUYS and SELLS across a chain's
// recent tokens, newest on top, refreshing every ~2.5s while the tab is visible and pausing
// when it is hidden (usePoll does both). ONE cached scan per chain feeds this and the buy
// ticker (see lib/server/recentBuys.ts), so N open tabs cost one scan.
//
// Rows have a fixed height and a stable key (txHash), so a new trade slides in on top without
// shifting anything below it - no layout jank. The size is read through the one USD doctrine
// (lib/usd.ts): a buy whose USD reference did not read shows its size in the quote asset, never
// a fabricated "$0" (see "untested is not clean").
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Avatar } from "./ui";
import { Bolt, CaretUp, CaretDown } from "./icons";
import { shortAddr, timeAgo } from "@/lib/format";
import { readUsd } from "@/lib/usd";

interface Trade {
  side: "buy" | "sell";
  token: string;
  symbol: string;
  name: string;
  logo: string;
  time: number;
  usd: number;
  baseAmount: number;
  quoteSymbol: string;
  quoteUsd: number;
  unread: string[];
  tokenAmount: number;
  /** The trader (buyer on a buy, seller on a sell). */
  buyer: string;
  txHash: string;
}

/** The one line of money per row, through the one doctrine (lib/usd.ts). */
const size = (t: Trade) => readUsd({ data: t, usd: t.usd, base: t.baseAmount, quoteSymbol: t.quoteSymbol, rate: t.quoteUsd });

export function LiveActivityFeed({ chain, label, max = 24, className }: { chain: string; label?: string; max?: number; className?: string }) {
  // Every 5 s while visible; usePoll stops when the tab is hidden, backs off on failure and
  // keeps the last good list on screen. persist: a short sessionStorage copy beats a skeleton.
  const poll = usePoll<{ trades?: Trade[] }>(withBase(`/api/recent-trades?chain=${encodeURIComponent(chain)}`), { every: 5000, persist: true }); // the server rescans every 15 s (lib/server/recentBuys.ts): 2.5 s returned the same answer ~6x, the busiest poll on the site at 10k visitors
  const trades = (Array.isArray(poll.data?.trades) ? poll.data!.trades : [])
    .filter((t) => t && typeof t.txHash === "string" && typeof t.token === "string")
    .slice(0, max);

  return (
    <section className={clsx("glass flex flex-col overflow-hidden p-0", className)} aria-label={`${label ?? "Live"} activity`}>
      <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3">
        <h2 className="flex items-center gap-1.5 font-display text-sm font-bold">
          <Bolt size={13} className="text-acc" /> Live activity
        </h2>
        <span
          className={clsx("chip !px-2 !py-0.5 text-[10px]", poll.error ? "chip-warn" : "border-up/30 bg-up/10 text-up")}
          title={poll.updatedAt ? `Updated ${new Date(poll.updatedAt).toLocaleTimeString()}` : "Loading"}
        >
          <span className={clsx("mr-1 inline-block h-1.5 w-1.5 rounded-full", poll.error ? "bg-warn" : "bg-up animate-pulseDot")} />
          {poll.error ? "retrying" : "live"}
        </span>
      </div>

      <div
        className="max-h-[520px] min-h-[120px] overflow-y-auto overscroll-contain [scrollbar-width:thin]"
        aria-live="polite"
        aria-atomic="false"
      >
        {trades.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-mut">
            {poll.loading ? "Loading recent trades…" : "No recent trades on this network yet."}
          </div>
        ) : (
          <ul className="divide-y divide-white/[0.04]">
            {trades.map((t) => {
              const buy = t.side === "buy";
              const m = size(t);
              return (
                <li key={`${t.txHash}:${t.buyer}:${t.side}:${t.tokenAmount}`} className="h-[52px]">
                  <Link
                    href={`/token/${t.token}?chain=${encodeURIComponent(chain)}`}
                    className="flex h-full items-center gap-2.5 px-3 transition hover:bg-white/[0.03]"
                  >
                    <Avatar address={t.token} symbol={t.symbol} logo={t.logo} size={28} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                        {buy ? <CaretUp size={10} className="shrink-0 text-up" /> : <CaretDown size={10} className="shrink-0 text-down" />}
                        <span className={buy ? "text-up" : "text-down"}>{buy ? "Buy" : "Sell"}</span>
                        <span className="truncate text-fg">{t.symbol}</span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-mut" title={m.title || undefined}>
                        {m.text}
                        <span className="text-mut/60"> · {shortAddr(t.buyer)}</span>
                      </div>
                    </div>
                    <span className="shrink-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-mut/70">{timeAgo(t.time)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
