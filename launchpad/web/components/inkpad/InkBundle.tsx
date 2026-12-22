"use client";

// INK Launcher's bundler: the shared multi-chain bundle desk (components/bundle/MultiChainBundle.tsx), fixed to Ink.
// The desk makes its wallets in the browser from one signature of the connected wallet; no server holds a key.
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import type { TokenSummary } from "@/components/TokenCard";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { inkCoinName } from "@/lib/inkpad/coins";
import { INKPAD } from "@/lib/inkpad/site";
import { Skeleton } from "@/components/ui";
import { InkPick } from "./InkPick";

const Desk = dynamic(() => import("@/components/bundle/MultiChainBundle").then((m) => m.MultiChainBundle), { ssr: false, loading: () => <Skeleton className="h-[320px] w-full rounded-2xl" /> });

/** What the desk can load: launched here, on a pool of its own, paired with ETH. */
const loadable = (t: TokenSummary) => (t.mode !== "CURVE" || t.graduated === true) && inkCoinName(t.quoteSymbol) === "ETH";
const inDesk = (address: string) => `/ink/bundle?token=${address}`;

export function InkBundle() {
  const asked = useSearchParams().get("token") ?? "";
  const initialToken = /^0x[0-9a-fA-F]{40}$/.test(asked) ? asked : undefined;
  return (
    <div className="space-y-5" data-ink-bundle-desk>
      <InkPageHead icon="stack" title="Many wallets," accent="one click." chips={["Up to 300 wallets", "1% on buys and sells"]} className="mx-auto w-full max-w-[1100px]" />
      {/* (keyed by the token: the desk reads it once, when it opens) */}
      <Desk key={initialToken ?? ""} chain={INKPAD.chainKey} initialToken={initialToken} only />
      {initialToken ? null : <InkPick title="Pick a token" href={inDesk} only={loadable} wide className="mx-auto w-full max-w-[1100px]" data-ink-bundle-pick="" />}
    </div>
  );
}
