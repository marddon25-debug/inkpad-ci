"use client";
// The moving price line under the header: every token with its coin and market cap, each in a dark bead of its own, so it
// stands out on the purple. It waits under the pointer, and is still (it scrolls by hand) for a reader who asked for less motion.
import Link from "next/link";
import { useMemo } from "react";
import clsx from "clsx";
import { inkSort } from "@/lib/inkpad/board";
import { inkTokenHref } from "@/lib/inkpad/site";
import { InkFace, capOf, useInkTokens } from "./InkToken";

export function InkTicker() {
  const { tokens } = useInkTokens();
  const list = useMemo(() => (tokens ? inkSort(tokens, "volume").slice(0, 24) : null), [tokens]);
  // (its place is kept from the first paint on, so the page under it does not drop when the prices arrive)
  if (!list) return <div className="ink-ticker" aria-hidden><div className="ink-ticker-band" /></div>;
  if (list.length === 0) return null;
  // a short list is repeated so the line fills a wide screen; every copy after the first is hidden from a screen reader
  const copies = list.length > 3 ? Math.max(2, 2 * Math.ceil(12 / list.length)) : 1;
  return (
    <div className="ink-ticker mx-auto max-w-7xl" data-ink-ticker>
      <div className="ink-ticker-band relative overflow-hidden">
        <div className={clsx("flex w-max", copies > 1 && "ink-ticker-run")} style={{ "--n": list.length * copies } as React.CSSProperties}>
          {Array.from({ length: copies }, (_, c) => list.map((t) => {
            const href = inkTokenHref(t.address);
            if (!href) return null;
            return (
              <Link key={`${c}${t.address}`} href={href} prefetch={false} tabIndex={c ? -1 : undefined} aria-hidden={c ? true : undefined} className="relative isolate flex shrink-0 items-center gap-[9px] text-[14px] leading-none">
                <InkFace address={t.address} symbol={t.symbol} logo={t.logo} size={24} alt={c ? "" : undefined} />
                <span className="font-bold text-fg"><bdi dir="ltr">{t.symbol || "-"}</bdi></span>
                <span className="num font-semibold text-[#dccdff]">{capOf(t).text}</span>
              </Link>
            );
          }))}
        </div>
      </div>
    </div>
  );
}
