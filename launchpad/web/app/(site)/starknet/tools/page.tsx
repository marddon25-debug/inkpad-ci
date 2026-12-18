// /starknet/tools: StarkTools, STARKPad's tool section (served on starkpad.fun like every /starknet page). Dark until
// NEXT_PUBLIC_STARKTOOLS=1 (lib/starknet/starktools/flag.ts): with the flag off this route is a 404 and nothing links
// to it, so the live site is unchanged until release review.
import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { STARKTOOLS } from "@/lib/starknet/starktools/flag";
import { StarkToolsHub } from "@/components/starknet/starktools/StarkToolsHub";

export const metadata: Metadata = {
  title: { absolute: "StarkTools · STARKPad" },
  description: "STARKPad's tools for Starknet: balance checker, approvals, holder snapshots, multisend, locks, burn, bundle and more.",
  robots: STARKTOOLS ? undefined : { index: false, follow: false },
};

export default function StarkToolsPage() {
  if (!STARKTOOLS) notFound();
  return (
    <div className="mx-auto max-w-[1100px] space-y-4">
      <div>
        <Link href="/starknet" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← STARKPad</Link>
        <h1 className="font-display text-xl font-semibold">StarkTools</h1>
        <p className="text-[12px] text-mut">Tools for your Starknet wallets and tokens. Free unless a tool says otherwise; you see the network fee before you sign.</p>
      </div>
      <Suspense fallback={<div aria-busy="true" aria-label="Loading" className="skeleton h-64 w-full rounded-2xl" />}>
        <StarkToolsHub />
      </Suspense>
    </div>
  );
}
