"use client";
import dynamic from "next/dynamic";

// Wallet SDKs (EVM + Solana extensions) load only on the client, so the app is loaded without SSR; a quiet outline of
// the page holds its place meanwhile.
function Skeleton() {
  return (
    <div className="mx-auto max-w-4xl animate-pulse space-y-5" aria-label="Loading the revoke app">
      <div className="h-56 rounded-[16px] bg-white/[0.04]" />
      <div className="h-40 rounded-[16px] bg-white/[0.03]" />
    </div>
  );
}
const RevokeApp = dynamic(() => import("@/components/revoke/RevokeApp").then((m) => m.RevokeApp), { loading: Skeleton });

export default function RevokePage() {
  return <RevokeApp />;
}
