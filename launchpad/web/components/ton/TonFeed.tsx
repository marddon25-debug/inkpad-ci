"use client";
// Newest launches on the UniPad TON pad with curve progress and market cap (/api/ton?op=markets).
import { useEffect, useState } from "react";
import Link from "next/link";
import type { TonConfig } from "@/lib/ton/core";
import { Avatar, ProgressBar } from "@/components/ui";
import { liveUsd, useNativeUsd } from "@/components/dev/devUi";
import { fmtCompact, fmtUsdCompact, timeAgo } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { visibleInterval } from "@/lib/client/visibleInterval";

export interface TonMarketRow {
  curve: string; name: string; symbol: string; image: string | null; creator: string;
  graduated: boolean; progress: number; mcapTon: number; createdAt: number;
}

export function TonFeed({ cfg }: { cfg: TonConfig }) {
  const [rows, setRows] = useState<TonMarketRow[] | null>(null);
  const [err, setErr] = useState("");
  const tonUsd = liveUsd(useNativeUsd("TON"));
  useEffect(() => {
    let live = true;
    const read = () => fetch(withBase(`/api/ton?op=markets&chain=${cfg.key}`), { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
        if (live) { setRows(j.launches); setErr(""); }
      })
      .catch((e) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    read();
    const t = visibleInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [cfg.key]);

  if (!rows) return <div className="glass p-4 text-sm text-mut">{err ? `Launches could not be read: ${err}` : "Loading launches…"}</div>;
  if (rows.length === 0) return <div className="glass p-4 text-sm text-mut">No launches yet. Be the first.</div>;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {rows.map((m) => (
        <Link key={m.curve} href={`/token/${m.curve}?chain=${cfg.key}`} className="glass flex gap-3 p-3 hover:border-acc">
          <Avatar address={m.curve} symbol={m.symbol} size={48} logo={m.image} />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate font-medium">{m.name} <span className="text-mut">${m.symbol}</span></span>
              <span className="shrink-0 text-xs text-mut">{timeAgo(m.createdAt)}</span>
            </div>
            <div className="flex justify-between text-xs text-mut">
              <span>mcap {tonUsd ? fmtUsdCompact(m.mcapTon * tonUsd) : `${fmtCompact(m.mcapTon)} TON`}</span>
              <span>{m.graduated ? "on STON.fi" : `${(m.progress * 100).toFixed(1)}% to STON.fi`}</span>
            </div>
            <ProgressBar bps={Math.round(m.progress * 10000)} />
          </div>
        </Link>
      ))}
    </div>
  );
}
