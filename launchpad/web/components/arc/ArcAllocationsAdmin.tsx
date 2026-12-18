"use client";
// /dev/admin → Arc allocations: the launcher's permit signer and cap, and any launch's allocations.
// Read-only. The owner changes the signer / cap on the launcher itself (setAllocSigner,
// setAllocCapBps, at most 30%); the signer key lives only in the ALLOC_SIGNER_KEY Fly secret.
import { useState } from "react";
import { ArcAllocationsCard, useArcAllocations } from "@/components/arc/ArcAllocationsCard";
import { fmtAllocPct } from "@/lib/arcAllocations";

const PROBE = "0x0000000000000000000000000000000000000001";

export function ArcAllocationsAdmin() {
  const [token, setToken] = useState("");
  const looked = /^0x[0-9a-fA-F]{40}$/.test(token) ? token : null;
  const config = useArcAllocations(PROBE) as (ReturnType<typeof useArcAllocations> & { allocSigner?: string; allocCapBps?: number }) | null;
  const data = useArcAllocations(looked, !!looked);
  return (
    <section className="glass mt-6 space-y-3 p-4" aria-labelledby="arc-alloc-admin">
      <h2 id="arc-alloc-admin" className="text-sm font-semibold">Arc · supply kept aside</h2>
      {!config ? <p className="text-[12px] text-mut">Reading the launcher…</p>
        : !config.configured ? <p className="text-[12px] text-mut">The Arc launcher is not configured in this build (NEXT_PUBLIC_ARC_V3_LAUNCHER_MAINNET).</p>
        : config.unread ? <p className="text-[12px] text-warn">Launcher not read right now.</p>
        : (
          <dl className="grid grid-cols-2 gap-2 text-[12px]">
            <div><dt className="text-mut">Permit signer</dt><dd className="font-mono">{config.allocSigner}</dd></div>
            <div><dt className="text-mut">Cap (non-owner)</dt><dd>{config.allocCapBps !== undefined ? fmtAllocPct(Number(config.allocCapBps)) : "-"} · hard cap 30%</dd></div>
          </dl>
        )}
      <input className="input py-1.5 font-mono text-xs" placeholder="Token 0x… to inspect its allocations" aria-label="Token address" value={token} onChange={(e) => setToken(e.target.value.trim())} />
      {looked && <ArcAllocationsCard data={data} />}
    </section>
  );
}
