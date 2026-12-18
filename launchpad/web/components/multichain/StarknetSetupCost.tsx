"use client";
// Chains picker, Starknet ticked: the all-in cost of trading on Starknet (lib/multichain/starknetSetup.ts quote), shown
// before the launch; the creator pays it on the token page after the copy is on (one USDC payment on the home chain).
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { fmtUsd } from "@/lib/format";
import { DEFAULT_INVENTORY_USD, DEFAULT_PUSH_DAYS, quoteStarknetSetup, type SetupQuote } from "@/lib/multichain/starknetSetup";

export function StarknetSetupCost() {
  const [q, setQ] = useState<SetupQuote | null>(null);
  useEffect(() => {
    let stop = false;
    void fetch(withBase("/api/multichain/starknet"), { cache: "no-store" }).then((r) => r.json()).then((j) => {
      if (!stop && j?.strkUsd > 0) setQ(quoteStarknetSetup({ strkUsd: j.strkUsd }));
    }).catch(() => undefined);
    return () => { stop = true; };
  }, []);
  return (
    <div className="space-y-0.5 rounded-lg border border-white/[0.07] bg-black/20 p-2 text-[11px]" data-testid="starknet-setup-cost">
      <div className="flex justify-between font-semibold"><span>Trading on Starknet, all in</span><span className="font-mono">{q ? fmtUsd(q.totalUsd) : "reading…"}</span></div>
      {q?.lines.map((l) => <div key={l.label} className="flex justify-between text-mut"><span>{l.label}</span><span className="font-mono">{fmtUsd(l.usd)}</span></div>)}
      <p className="text-mut">Paid in USDC on the token page once the Starknet copy is on (defaults: ${DEFAULT_INVENTORY_USD} inventory a side, a {DEFAULT_PUSH_DAYS}-day price feed; both adjustable there). UniPad never fronts it: no payment, no market.</p>
    </div>
  );
}
