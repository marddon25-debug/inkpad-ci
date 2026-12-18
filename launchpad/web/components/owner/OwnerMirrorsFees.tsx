"use client";
// Owner: where the Uni-stock fees are and the button that collects the sell fees (lib/server/mirrorFees.ts).
import { useState } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import type { FeeState } from "@/lib/server/mirrorFees";

const usd = (raw: string | undefined) => (raw == null ? "-" : (Number(raw) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

export function OwnerMirrorsFees() {
  const toast = useToast();
  const q = usePoll<FeeState>(withBase("/api/mirror/fees"), { every: 60_000 });
  const [busy, setBusy] = useState(false);
  const s = q.data;
  async function collect() {
    setBusy(true);
    try {
      const r = await fetch(withBase("/api/mirror/fees"), { method: "POST" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? "Couldn't collect right now.");
      toast({ kind: "ok", text: `Collected ${usd(j.amount)} USDG to the fee wallet on Robinhood Chain.` });
      q.refresh();
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message : "Couldn't collect right now." });
    } finally { setBusy(false); }
  }
  return (
    <section className="glass p-4">
      <h2 className="font-display text-[15px] font-semibold text-white">Uni stock fees</h2>
      <ul className="mt-3 space-y-2 text-[12px]">
        <li className="flex justify-between gap-3"><span className="text-mut">Buy fee 3.6%: arrives as USDG in the fee wallet on Robinhood Chain with every buy</span><span className="font-mono text-white">{usd(s?.walletUsdg)} USDG</span></li>
        <li className="flex justify-between gap-3"><span className="text-mut">Instant fee 0.4%: minted as Uni tokens to the fee wallet on Arc (20% to referrers)</span><span className="font-mono text-white">see wallet</span></li>
        <li className="flex justify-between gap-3"><span className="text-mut">Sell fee 4%: earned in the sell router from {s?.sales ?? "-"} sales, {usd(s?.swept)} already collected</span><span className="font-mono text-white">{usd(s?.earned)} USDG</span></li>
      </ul>
      <button type="button" onClick={() => void collect()} disabled={busy || !s || BigInt(s.sweepable) < 10_000n} className="btn mt-3 w-full">
        {busy ? "Collecting…" : `Collect ${usd(s?.sweepable)} USDG of sell fees`}
      </button>
      {q.error && <p className="mt-2 text-[11px] text-warn">{q.error}</p>}
    </section>
  );
}
