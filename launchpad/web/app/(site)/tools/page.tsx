"use client";
import dynamic from "next/dynamic";
import { Suspense } from "react";

// Wallet SDKs (Solana + EVM extensions) load only on the client, so the hub is loaded without SSR; a quiet outline of
// the page holds its place meanwhile.
function Skeleton() {
  return (
    <div className="animate-pulse space-y-6" aria-label="Loading tools">
      <div className="h-64 rounded-[16px] bg-white/[0.04] sm:h-72" />
      <div className="flex gap-2">{Array.from({ length: 5 }, (_, i) => <div key={i} className="h-9 w-24 rounded-full bg-white/[0.04]" />)}</div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{Array.from({ length: 6 }, (_, i) => <div key={i} className="h-40 rounded-[16px] bg-white/[0.03]" />)}</div>
    </div>
  );
}
const ToolsHub = dynamic(() => import("@/components/tools/ToolsHub").then((m) => m.ToolsHub), { loading: Skeleton });

export default function ToolsPage() {
  return (
    <div className="mx-auto max-w-7xl">
      <Suspense fallback={<Skeleton />}><ToolsHub /></Suspense>
    </div>
  );
}
