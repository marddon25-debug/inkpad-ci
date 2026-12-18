"use client";
// Owner-only desk around <TopTraders>: sign once with the platform owner's wallet, then the ranked
// snapshot loads and each wallet can be followed into this tab's copier.
import { useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { useChain } from "@/components/ChainProvider";
import { ConnectWallet } from "@/components/ConnectWallet";
import { loadOwnerSig, signOwner } from "@/lib/client/copytrade/ownerSig";
import { useCopyEngineView } from "@/components/copytrade/CopyTrade";
import { TopTraders, type TopTradersSnapshot } from "@/components/copytrade/TopTraders";

export function TradersDesk() {
  const v = useCopyEngineView();
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const [snap, setSnap] = useState<TopTradersSnapshot | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function open() {
    if (!address) return;
    setBusy(true); setErr("");
    try {
      // Signed with exactly the account shown; reused from the picks page for 12 h (lib/client/copytrade/ownerSig.ts).
      const { signature, at } = loadOwnerSig(address) ?? (await signOwner(address));
      const r = await fetch(withBase("/api/copytrade/traders"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner: address, signature, chain, at }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      setSnap(j as TopTradersSnapshot);
    } catch (e) {
      setErr((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "Failed");
    } finally { setBusy(false); }
  }
  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 className="page-title">Copytrade traders</h1>
        <div className="flex gap-2">
          <Link className="btn btn-ghost btn-sm" href="/copytrade/picks">My picks</Link>
          <Link className="btn btn-ghost btn-sm" href="/copytrade">Back to copytrade</Link>
        </div>
      </div>
      {!snap && (
        <section className="glass p-5">
          <p className="text-[14px] text-white">Owner only.</p>
          <p className="hint mt-1">Sign a message with the platform owner&apos;s wallet to open the ranked list. Nothing is sent on chain.</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {isConnected && <span className="font-mono text-[12px] text-mut">connected {address?.slice(0, 6)}…{address?.slice(-4)}</span>}
            {process.env.NODE_ENV === "development" && <button className="btn btn-ghost btn-sm" onClick={() => void fetch(withBase("/api/copytrade/traders")).then((r) => r.json()).then((j) => setSnap(j as TopTradersSnapshot))}>Load (dev)</button>}
            {isConnected ? <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void open()}>{busy ? "Waiting for signature…" : "Sign to open"}</button> : <ConnectWallet />}
          </div>
          {err && <p className="mt-2 text-[12px] text-danger">{err}</p>}
        </section>
      )}
      {snap && <TopTraders v={v} snap={snap} />}
      {snap && <p className="hint">Follow adds the wallet to this tab&apos;s copier with default settings: open <Link className="underline" href="/copytrade">copytrade</Link> to unlock and start copying.</p>}
    </div>
  );
}
