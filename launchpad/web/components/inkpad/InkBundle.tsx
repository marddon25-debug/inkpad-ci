"use client";

// INK Launcher's bundler: the shared multi-chain bundle desk (components/bundle/MultiChainBundle.tsx), fixed to Ink.
// The desk makes its wallets in the browser from one signature of the connected wallet; no server holds a key.
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import dynamic from "next/dynamic";
import { INKPAD } from "@/lib/inkpad/site";
import { Skeleton } from "@/components/ui";

const Desk = dynamic(() => import("@/components/bundle/MultiChainBundle").then((m) => m.MultiChainBundle), { ssr: false, loading: () => <Skeleton className="h-[320px] w-full rounded-2xl" /> });

export function InkBundle({ initialToken }: { initialToken?: string }) {
  return (
    <div className="space-y-5" data-ink-bundle-desk>
      <InkPageHead kicker="Bundler" title="Many wallets," accent="one click." className="mx-auto w-full max-w-[1100px]" />
      <Desk chain={INKPAD.chainKey} initialToken={initialToken} only />
    </div>
  );
}
