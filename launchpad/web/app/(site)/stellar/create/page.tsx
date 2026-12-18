"use client";
// /stellar/create[?chain=<key>] - launch a token on the UniPad Stellar pad.
import { Suspense } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { stellarChain, stellarLive } from "@/lib/chains";

// The Stellar SDK and wallet modules load in the browser only.
const StellarLaunch = dynamic(() => import("@/components/stellar/StellarLaunch").then((m) => m.StellarLaunch), {
  ssr: false,
  loading: () => <div className="glass p-4 text-sm text-mut">Loading the launch form…</div>,
});

function StellarCreate() {
  const router = useRouter();
  const params = useSearchParams();
  const asked = stellarChain(params.get("chain"));
  const cfg = asked && stellarLive(asked) ? asked : undefined;
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <Link href="/stellar" className="text-xs text-mut hover:text-fg">← Stellar launches</Link>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">Launch on Stellar</h1>
        <p className="max-w-2xl text-sm text-mut">One transaction: your token, its bonding curve and your opening buy. Nobody can buy before you.</p>
      </header>
      <StellarLaunch cfg={cfg} onLaunched={(token, key) => router.push(`/token/${token}?chain=${key}`)} />
    </div>
  );
}

// useSearchParams opts the tree out of static rendering, so it needs a Suspense boundary.
export default function StellarCreatePage() {
  return (
    <Suspense fallback={<div className="glass mx-auto max-w-6xl p-4 text-sm text-mut">Loading…</div>}>
      <StellarCreate />
    </Suspense>
  );
}
