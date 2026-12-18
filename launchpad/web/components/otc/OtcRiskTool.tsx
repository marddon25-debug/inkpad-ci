"use client";
// The standalone risk analyzer: any token, NFT or LP on any chain the desk reads.
import { useState } from "react";
import { OTC_CHAINS } from "@/lib/otc/config";
import { Search } from "@/components/icons";
import { RiskPanel, type RiskReportView } from "./RiskPanel";
import { getJson } from "./shared";

export function OtcRiskTool({ initial }: { initial?: { chain?: string; address?: string } }) {
  const [chain, setChain] = useState(initial?.chain && OTC_CHAINS.some((c) => c.key === initial.chain) ? initial.chain : "base");
  const [address, setAddress] = useState(initial?.address ?? "");
  const [tokenId, setTokenId] = useState("");
  const [r, setR] = useState<RiskReportView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const go = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!address.trim()) return;
    setErr("");
    setBusy(true);
    try {
      const q = new URLSearchParams({ chain, address: address.trim(), ...(tokenId.trim() ? { tokenId: tokenId.trim(), kind: "nft" } : {}) });
      setR((await getJson<{ report: RiskReportView }>(`/api/otc/risk?${q}`)).report);
    } catch (x) {
      setR(null);
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mx-auto max-w-[720px]">
      <form className="glass flex flex-col gap-2 p-2 sm:flex-row" onSubmit={go}>
        <select className="input !h-11 sm:!w-auto" value={chain} onChange={(e) => setChain(e.target.value)} aria-label="Network">
          {OTC_CHAINS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-white/[0.09] bg-black/30 px-3 focus-within:border-acc/50">
          <Search size={14} className="shrink-0 text-mut" />
          <input className="h-11 w-full min-w-0 bg-transparent font-mono text-[13px] text-white outline-none placeholder:text-mut/60" value={address} onChange={(e) => setAddress(e.target.value)} spellCheck={false} placeholder="Token, NFT, LP or mint address" aria-label="Address" />
        </div>
        <input className="input !h-11 font-mono sm:!w-28" inputMode="numeric" value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder="Token id" aria-label="Token id (optional)" />
        <button type="submit" className="btn btn-primary !h-11" disabled={busy || !address.trim()}>{busy ? "Checking…" : "Analyze"}</button>
      </form>
      {err && <p role="alert" className="mt-2 text-[12px] text-danger">{err}</p>}
      <div className="mt-3">{r ? <RiskPanel r={r} open /> : busy ? <div className="h-[58px] animate-pulse rounded-xl bg-white/[0.03]" /> : null}</div>
    </section>
  );
}
