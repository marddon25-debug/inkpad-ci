"use client";
// Top holders at a glance, beside the trade panel (the full list stays in the Holders tab under the chart).
// From the same on-chain read as the page's market stats; the deployer and labelled wallets are tagged.
import type { MarketData } from "@/lib/server/marketdata";
import { isUnread, UNREAD_HOLDERS } from "@/lib/unread";
import { mirrorByAddress } from "@/lib/mirrors";
import { QuoteLogo } from "@/components/QuoteLogo";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function TopHoldersCard({ market, creator, labels, explorer, onAll, pool }: {
  market: MarketData | null; creator?: string; labels?: Record<string, string>; explorer?: string; onAll?: () => void;
  /** The pool's own holding (its liquidity), listed first and tagged POOL; not counted as a holder. */
  pool?: { address: string; pct: number; quote?: string; quoteSymbol?: string } | null;
}) {
  if (!market || isUnread(market, UNREAD_HOLDERS) || (!market.topHolders?.length && !pool)) return null;
  const top = [...(pool ? [{ ...pool, ageDays: 0 }] : []), ...(market.topHolders ?? []).filter((h) => !pool || h.address.toLowerCase() !== pool.address.toLowerCase())].slice(0, 8);
  const max = Math.max(...top.map((h) => h.pct), 0.0001);
  return (
    <div className="glass space-y-2 p-4">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">Top holders</span>
        <button type="button" onClick={onAll} className="tap text-[11px] text-acc hover:underline">{market.holders.toLocaleString("en-US")} {market.holders === 1 ? "holder" : "holders"} →</button>
      </div>
      <ul className="space-y-1.5">
        {top.map((h, i) => {
          const tag = pool && h.address.toLowerCase() === pool.address.toLowerCase() ? "POOL" : labels?.[h.address.toLowerCase()]; // no DEV tag on holder rows (owner 2026-12-14: no wallet tags in holders)
          return (
            <li key={h.address} className="relative overflow-hidden rounded-md">
              <span className="absolute inset-y-0 left-0 rounded-md bg-acc/10" style={{ width: `${Math.max(2, (h.pct / max) * 100)}%` }} />
              <span className="relative flex items-center justify-between gap-2 px-2 py-1 text-[11px]">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="w-4 text-mut">{i + 1}</span>
                  {explorer ? <a href={`${explorer}/address/${h.address}`} target="_blank" rel="noreferrer" className="tap font-mono text-fg hover:text-acc">{short(h.address)}</a> : <span className="font-mono text-fg">{short(h.address)}</span>}
                  {tag && <span className="rounded border border-warn/40 px-1 text-[9px] text-warn">{tag}</span>}
                  {tag === "POOL" && pool?.quote && pool.quoteSymbol && mirrorByAddress(pool.quote) && <span className="flex items-center gap-1 text-mut"><QuoteLogo address={pool.quote} symbol={pool.quoteSymbol} size={12} />{pool.quoteSymbol}</span>}
                </span>
                <span className="font-mono text-fg">{h.pct < 0.01 ? "<0.01" : h.pct.toFixed(2)}%</span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
