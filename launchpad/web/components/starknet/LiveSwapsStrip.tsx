"use client";
// The live swaps strip over Discover's markets (2026-12-08): the newest LANDED trades of the tokens on screen, each a
// link to its token page. Fed by the tab's one price stream (useSnTrades); a trade appears only once its receipt
// landed (owner rule), never when it is sent. Fixed 44 px tall from the first paint, so the page below never moves; a
// new chip slides in with transform + opacity only, and not at all under prefers-reduced-motion. It opens with the newest
// stored landed trades (one request on mount, owner 2026-12-09), so it is never blank on a quiet hour. Rules:
// lib/starknet/swapStrip.ts.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { fmtUsdCompact } from "@/lib/format";
import { useSnTrades } from "@/lib/client/snLivePrices";
import { withBase } from "@/lib/basePath";
import { mergeSwaps, seedSwaps, swapLabel, type SwapChip, type SwapIn } from "@/lib/starknet/swapStrip";

export function LiveSwapsStrip({ symbolOf, className }: { /** the ticker of a token on screen (key: liveKey form, as the stream sends it) */ symbolOf: (token: string) => string | undefined; className?: string }) {
  const [chips, setChips] = useState<readonly SwapChip[]>([]);
  const take = useCallback((batch: SwapIn[]) => setChips((prev) => mergeSwaps(prev, batch)), []);
  useSnTrades(true, take);
  useEffect(() => {
    const ac = new AbortController();
    fetch(withBase("/api/starknet/recent-swaps"), { cache: "no-store", signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { swaps?: SwapIn[] } | null) => { if (Array.isArray(j?.swaps)) setChips((prev) => seedSwaps(prev, j.swaps)); })
      .catch(() => { /* the live stream still fills it */ });
    return () => ac.abort();
  }, []);
  return (
    <section aria-label="Live swaps" data-live-swaps className={clsx("flex h-[44px] min-w-0 items-center gap-2 overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.02] pl-3", className)}>
      <span className="flex shrink-0 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-mut">
        <span aria-hidden data-live-dot className="h-1.5 w-1.5 rounded-full bg-[#3ee08f]" />Live
      </span>
      {chips.length === 0 ? (
        <span className="truncate pr-3 text-[12px] text-mut">Landed trades of the tokens on this page show here.</span>
      ) : (
        <ul className="flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-x-auto overscroll-x-contain pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {chips.map((c) => (
            <li key={c.key} className="shrink-0 motion-safe:animate-[tp-slide_.22s_ease-out]">
              <Link prefetch={false} href={`/terminal/${c.t}?chain=starknet`} data-swap-chip={c.s}
                className={clsx("num inline-flex h-[44px] items-center whitespace-nowrap px-2 text-[12.5px] font-semibold", c.s === "buy" ? "text-up" : "text-down")}>
                <span className={clsx("rounded-md px-2 py-1", c.s === "buy" ? "bg-up/10" : "bg-down/10")}>{swapLabel(c, symbolOf(c.t) ?? c.y, fmtUsdCompact)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
