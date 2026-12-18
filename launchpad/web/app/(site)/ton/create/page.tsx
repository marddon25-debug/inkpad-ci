"use client";
// /ton/create?chain=ton-testnet - launch on the UniPad TON pad (TonConnect).
import { Suspense } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { TON_LIVE, tonChain, tonLive } from "@/lib/ton/config";

const TonProvider = dynamic(() => import("@/components/ton/TonProvider").then((m) => m.TonProvider), { ssr: false });
const TonLaunch = dynamic(() => import("@/components/ton/TonLaunch").then((m) => m.TonLaunch), {
  ssr: false,
  loading: () => <div className="glass p-5 text-sm text-mut">Loading…</div>,
});

function Inner() {
  const q = useSearchParams();
  const cfg = tonChain(q.get("chain")) ?? TON_LIVE[0];
  if (!cfg || !tonLive(cfg)) return <div className="glass p-5 text-sm text-mut">The UniPad TON pad is not live on that network yet.</div>;
  return <TonProvider><TonLaunch cfg={cfg} /></TonProvider>;
}

export default function TonCreatePage() {
  return <div className="mx-auto max-w-2xl"><Suspense><Inner /></Suspense></div>;
}
