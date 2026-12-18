"use client";
// Owner: every Arc launch with creator tax or platform fees waiting, each with its Collect card (TaxCollectCard shows
// the buttons this wallet may use: platform fees for the owner, creator tax where the owner is also the deployer).
import { useEffect, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { TaxCollectCard } from "@/components/arc/TaxCollectCard";

type Row = { token: string; symbol: string; creatorSideUsd: number; platformSideUsd: number };

export function OwnerTaxPanel() {
  const [rows, setRows] = useState<Row[] | null>(null);
  useEffect(() => {
    let dead = false;
    const load = () => fetch(withBase("/api/arc/tax"), { cache: "no-store" }).then((r) => r.json())
      .then((d) => { if (!dead) setRows(((d?.rows ?? []) as Row[]).filter((r) => r.creatorSideUsd >= 0.01 || r.platformSideUsd >= 0.01).sort((a, b) => b.creatorSideUsd + b.platformSideUsd - a.creatorSideUsd - a.platformSideUsd)); })
      .catch(() => { if (!dead) setRows([]); });
    void load();
    const stop = visiblePoll(load, 60_000);
    return () => { dead = true; stop(); };
  }, []);
  const total = (rows ?? []).reduce((a, r) => a + r.creatorSideUsd + r.platformSideUsd, 0);
  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between">
        <h3 className="font-display font-bold">Tax &amp; fees waiting</h3>
        <span className="font-mono text-sm text-fg">{rows === null ? "…" : `$${total.toLocaleString("en-US", { maximumFractionDigits: 2 })}`}</span>
      </div>
      <p className="text-[12px] text-mut">Creator tax in each launch&apos;s vault and fees the pool hook holds in tokens. The keeper collects any launch with $100+ waiting every hour; collect sooner here.</p>
      {rows !== null && rows.length === 0 && <p className="text-[12px] text-mut">Nothing waiting.</p>}
      <div className="grid gap-3 md:grid-cols-2">
        {(rows ?? []).slice(0, 12).map((r) => (
          <div key={r.token} className="space-y-1.5">
            <Link prefetch={false} href={`/token/${r.token}?chain=arc-mainnet`} className="text-[12px] font-semibold text-acc hover:underline">${r.symbol} →</Link>
            <TaxCollectCard token={r.token} />
          </div>
        ))}
      </div>
    </div>
  );
}
