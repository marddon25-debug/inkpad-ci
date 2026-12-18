"use client";
// Token page "Supply" card: the supply an Arc launch kept aside, read from the chain for
// everyone (never gated). Also feeds holder-list labels, so an allocation wallet is never
// mistaken for a buyer.
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { fmtAllocPct, grantUnlockText, type ArcGrantView } from "@/lib/arcAllocations";

export interface ArcAllocationsData {
  configured: boolean;
  unread?: boolean;
  launched?: boolean;
  vault?: string;
  totalBps?: number;
  asOf?: { block: string; timestamp: string };
  grants: ArcGrantView[];
}

type Raw = Omit<ArcAllocationsData, "grants"> & { grants: Record<string, string | number>[] };

export function useArcAllocations(token: string | null | undefined, enabled = true): ArcAllocationsData | null {
  const [data, setData] = useState<ArcAllocationsData | null>(null);
  useEffect(() => {
    if (!enabled || !token) { setData(null); return; }
    let dead = false;
    fetch(withBase(`/api/arc/allocations?token=${token}`), { cache: "no-store" })
      .then((r) => r.json() as Promise<Raw>)
      .then((j) => {
        if (dead || !j || typeof j !== "object") return;
        const grants = (j.grants ?? []).map((g) => ({
          beneficiary: String(g.beneficiary), lock: Number(g.lock), bps: Number(g.bps), start: BigInt(g.start), duration: BigInt(g.duration),
          amount: BigInt(g.amount), claimed: BigInt(g.claimed), vested: BigInt(g.vested),
        }));
        setData({ ...j, grants });
      })
      .catch(() => { if (!dead) setData({ configured: true, unread: true, grants: [] }); });
    return () => { dead = true; };
  }, [token, enabled]);
  return data;
}

/** lowercase address -> short label, for holder lists. */
export function arcAllocationLabels(d: ArcAllocationsData | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!d?.grants.length) return out;
  if (d.vault) out[d.vault.toLowerCase()] = "allocation vault (locked)";
  for (const g of d.grants) out[g.beneficiary.toLowerCase()] = `allocation ${fmtAllocPct(g.bps)} · ${["unlocked", "cliff", "vesting"][g.lock] ?? "?"}`;
  return out;
}

const tokens = (raw: bigint) => {
  const whole = raw / 10n ** 18n;
  return whole >= 1_000_000n ? `${(Number(whole) / 1e6).toFixed(2)}M` : whole >= 1_000n ? `${(Number(whole) / 1e3).toFixed(1)}K` : whole.toString();
};

/** Token page "Supply": one bar for pool / kept aside / platform, then one line per kept-aside wallet.
 *  `platformBps` (the launcher's platform stamp) folds the old separate platform card in here. */
export function ArcAllocationsCard({ data, explorer, platformBps = 0 }: { data: ArcAllocationsData | null; explorer?: string; platformBps?: number }) {
  if (!data || !data.configured) return null;
  if (data.unread) {
    return <div className="glass p-4 text-[12px] text-mut"><span className="label">Supply</span><p className="mt-1">Allocations not read right now - this is not the same as none.</p></div>;
  }
  if (!data.launched) return null;
  const now = BigInt(data.asOf?.timestamp ?? Math.floor(Date.now() / 1000));
  const kept = data.totalBps ?? 0;
  const pool = Math.max(0, 10_000 - kept - platformBps);
  const parts = [
    { label: "Pool", bps: pool, dot: "bg-acc/60" },
    { label: "Kept aside", bps: kept, dot: "bg-warn/70" },
    { label: "Platform", bps: platformBps, dot: "bg-acc2/70" },
  ].filter((p) => p.bps > 0);
  const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  return (
    <div className="glass p-4" aria-label="Supply">
      <span className="label">Supply</span>
      <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-white/[0.06]" aria-hidden>
        {parts.map((p) => <span key={p.label} className={`h-full ${p.dot}`} style={{ width: `${p.bps / 100}%` }} />)}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-mut">
        {parts.map((p) => (
          <span key={p.label} className="inline-flex items-center gap-1.5">
            <span className={`h-1.5 w-1.5 rounded-full ${p.dot}`} />{p.label} <span className="num text-fg">{fmtAllocPct(p.bps)}</span>
          </span>
        ))}
      </div>
      {data.grants.length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-white/[0.06] pt-2 text-[11px]">
          {data.grants.map((g, i) => (
            <li key={`${g.beneficiary}-${i}`} className="flex items-center justify-between gap-2" title={g.lock === 0 ? `${tokens(g.amount)} delivered` : `claimed ${tokens(g.claimed)} / ${tokens(g.amount)}`}>
              {explorer ? <a href={`${explorer}/address/${g.beneficiary}`} target="_blank" rel="noreferrer" className="font-mono text-mut transition hover:text-acc">{short(g.beneficiary)}</a> : <span className="font-mono text-mut">{short(g.beneficiary)}</span>}
              <span className="text-mut">
                <span className="num text-fg">{fmtAllocPct(g.bps)}</span> · {grantUnlockText(g, now).replace(/ at launch$/, "")}
                {g.vested > g.claimed && ` · ${tokens(g.vested - g.claimed)} claimable`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
