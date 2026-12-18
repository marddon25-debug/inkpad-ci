"use client";
// The EVM pads' own rates, read from each pad contract right now (/api/fee-model: the pad's
// tradeFeeBps(), its LaunchRouter's platformFeeBps() and its creationFee()). They live only on
// chain, so the whitepaper reads them instead of printing a number that could be stale.
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { bpsLabel } from "@/lib/appFee";

interface Model { chain: string; label: string; mainnet: boolean; rpcLive: boolean; creationFee: number; creationFeeSymbol: string; poolFeeBps: number; curveFeeBps: number; notes?: string[] }

const rate = (bps: number) => (bps < 0 ? "Unread" : bpsLabel(bps));

export function LiveEvmFees({ chains }: { chains: string[] }) {
  const [models, setModels] = useState<Model[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    fetch(withBase("/api/fee-model?chain=all"))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { models?: Model[] }) => { if (live) setModels((d.models ?? []).filter((m) => chains.includes(m.chain))); })
      .catch((e) => { if (live) setErr(e instanceof Error ? e.message : "failed"); });
    return () => { live = false; };
  }, [chains]);

  return (
    <div id="fees-evm-live" className="scroll-mt-24">
      <h3 className="mb-2 font-display text-[15px] font-semibold text-white"><a href="#fees-evm-live" className="hover:text-acc">EVM pads, read live from each contract</a></h3>
      <div className="overflow-x-auto rounded-xl border border-white/[0.07]">
        <table className="w-full min-w-[520px] border-collapse text-left text-[13px]">
          <thead>
            <tr className="border-b border-white/[0.07] bg-white/[0.025]">
              <th scope="col" className="label px-3 py-2 font-medium">Network</th>
              <th scope="col" className="label px-3 py-2 text-right font-medium">Curve trade fee</th>
              <th scope="col" className="label px-3 py-2 text-right font-medium">Pool trade fee</th>
              <th scope="col" className="label px-3 py-2 text-right font-medium">Creation fee</th>
            </tr>
          </thead>
          <tbody>
            {models === null && !err && (
              <tr><td colSpan={4} className="px-3 py-3 text-mut">Reading the contracts…</td></tr>
            )}
            {err && (
              <tr><td colSpan={4} className="px-3 py-3 text-warn">Could not read the contracts right now ({err}). Every quote still shows the fee before you sign.</td></tr>
            )}
            {models?.map((m) => (
              <tr key={m.chain} className="border-b border-white/[0.05] last:border-b-0">
                <th scope="row" className="px-3 py-2 font-medium text-fg/90">{m.label}</th>
                <td className="num px-3 py-2 text-right text-white">{m.rpcLive ? rate(m.curveFeeBps) : "Unread"}</td>
                <td className="num px-3 py-2 text-right text-white">{m.rpcLive ? rate(m.poolFeeBps) : "Unread"}</td>
                <td className="num px-3 py-2 text-right text-white">{!m.rpcLive || m.notes?.some((x) => /creationFee/.test(x)) ? "Unread" : m.creationFee > 0 ? `${m.creationFee.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${m.creationFeeSymbol}` : "Free"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-[12px] text-mut">Source: each pad&apos;s tradeFeeBps(), its LaunchRouter&apos;s platformFeeBps() and creationFee(). Unread means the network did not answer; it is not a zero.</p>
    </div>
  );
}
