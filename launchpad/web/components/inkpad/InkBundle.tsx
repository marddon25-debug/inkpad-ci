"use client";

// INK Launcher's bundler: the shared multi-chain bundle desk (components/bundle/MultiChainBundle.tsx), fixed to Ink.
// The desk makes its wallets in the browser from one signature of the connected wallet; no server holds a key.
import dynamic from "next/dynamic";
import Link from "next/link";
import { useMemo } from "react";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { inkSort } from "@/lib/inkpad/board";
import { inkCoinName } from "@/lib/inkpad/coins";
import { INKPAD } from "@/lib/inkpad/site";
import { Skeleton } from "@/components/ui";
import { InkFace, capOf, useInkTokens, volOf } from "./InkToken";

const Desk = dynamic(() => import("@/components/bundle/MultiChainBundle").then((m) => m.MultiChainBundle), { ssr: false, loading: () => <Skeleton className="h-[320px] w-full rounded-2xl" /> });

/** The tokens the desk can load (launched here, on a pool of their own, paired with ETH): a tap in place of a pasted address. */
function Pick() {
  const { tokens } = useInkTokens();
  const list = useMemo(() => inkSort((tokens ?? []).filter((t) => (t.mode !== "CURVE" || t.graduated) && inkCoinName(t.quoteSymbol) === "ETH"), "volume").slice(0, 12), [tokens]);
  if (!list.length) return null;
  return (
    <section className="mx-auto w-full max-w-[1100px] space-y-3 pt-2" aria-labelledby="ink-pick-h" data-ink-bundle-pick>
      <h2 id="ink-pick-h" className="lq-h3 px-1">Pick a token</h2>
      <ul className="lq-card grid gap-1 p-2 sm:grid-cols-2 lg:grid-cols-3">
        {list.map((t) => (
          <li key={t.address}>
            <Link href={`/ink/bundle?token=${t.address}`} prefetch={false} className="lq-own flex items-center gap-3.5" data-fill>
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

export function InkBundle({ initialToken }: { initialToken?: string }) {
  return (
    <div className="space-y-5" data-ink-bundle-desk>
      <InkPageHead scene="bundle" title="Many wallets," accent="one click." className="mx-auto w-full max-w-[1100px]" />
      {/* (keyed by the token: the desk reads it once, when it opens) */}
      <Desk key={initialToken ?? ""} chain={INKPAD.chainKey} initialToken={initialToken} only />
      {initialToken ? null : <Pick />}
    </div>
  );
}
