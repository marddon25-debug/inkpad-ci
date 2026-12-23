"use client";
// A short list of tokens to tap, for a page that needs one (the Bundler) or has nothing of its own to show yet (an empty
// Portfolio). The same feed the board reads; nothing is drawn until it has a token.
import clsx from "clsx";
import Link from "next/link";
import { useMemo } from "react";
import type { TokenSummary } from "@/components/TokenCard";
import { inkSort } from "@/lib/inkpad/board";
import { InkFace, capOf, useInkTokens, volOf } from "./InkToken";

export function InkPick({ title, href, only, every, max = 12, wide, className, ...rest }: {
  title: string; href: (address: string) => string | null; only?: (t: TokenSummary) => boolean; /** with those that stand on no list */ every?: boolean; max?: number; wide?: boolean; className?: string; [data: `data-${string}`]: string | undefined;
}) {
  const { tokens } = useInkTokens(every);
  const list = useMemo(() => inkSort((tokens ?? []).filter((t) => !only || only(t)), "volume").slice(0, max), [tokens, only, max]);
  if (!list.length) return null;
  return (
    <section className={clsx("space-y-3 pt-2", className)} aria-label={title} {...rest}>
      <h2 className="lq-h3 px-1">{title}</h2>
      <ul className={clsx("lq-card grid gap-1 p-2 sm:grid-cols-2", wide && "lg:grid-cols-3")}>
        {list.map((t) => (
          <li key={t.address}>
            <Link href={href(t.address) ?? "/ink"} prefetch={false} className="lq-own flex items-center gap-3.5" data-fill>
              <InkFace address={t.address} symbol={t.symbol} logo={t.logo} size={42} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15.5px] font-bold leading-tight">{t.name || "-"}</span>
                <span className="lq-soft mt-0.5 block truncate text-[13px]"><bdi dir="ltr">${t.symbol || "-"}</bdi></span>
              </span>
              <span className="shrink-0 text-right">
                <span className="lq-num block text-[17px] leading-tight">{capOf(t).text}</span>
                <span className="num lq-soft mt-0.5 block text-[12.5px]">Vol {volOf(t)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
