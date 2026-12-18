"use client";
// The warning for an Elysium token whose way back to HYPE isn't guaranteed (lib/elysium/pairRisk.ts): a KNTQ pair (Boxa's
// KNTQ pool, re-read live) or wNVDAx's admin-held peg. A full note on the token panel, swap card and bundle; a badge in lists.
import { useEffect, useState } from "react";
import { getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { kntqPoolLiquid, pairRisk } from "@/lib/elysium/pairRisk";

type PoolLike = { t0: string; t1: string };
let live: Promise<boolean | null> | null = null;
/** Boxa's KNTQ pool liquidity, read once per page (null while unread or when the read failed). */
function useKntqLive(enabled: boolean): boolean | undefined {
  const [v, setV] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    const pub = getPublicClient(wagmiConfig, { chainId: 99901 });
    if (!pub) return;
    live ??= kntqPoolLiquid(pub as never);
    let dead = false;
    void live.then((x) => { if (!dead && x !== null) setV(x); });
    return () => { dead = true; };
  }, [enabled]);
  return v;
}

export function PairRiskNote({ token, pool, className = "mt-3" }: { token: string; pool: PoolLike | null | undefined; className?: string }) {
  const base = pairRisk(token, pool);
  const liquid = useKntqLive(base?.badge === "KNTQ pair");
  const r = pairRisk(token, pool, liquid);
  if (!r) return null;
  return (
    <p role={r.level === "warn" ? "alert" : "note"} className={`${className} rounded-lg border px-3 py-2 text-[12px] leading-snug ${r.level === "warn" ? "border-warn/40 bg-warn/[0.07] text-warn" : "border-white/10 bg-white/[0.03] text-mut"}`}>
      {r.text}
    </p>
  );
}

export function PairRiskBadge({ token, pool }: { token: string; pool: PoolLike | null | undefined }) {
  const r = pairRisk(token, pool);
  if (!r) return null;
  return <span title={r.text} className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${r.level === "warn" ? "bg-warn/15 text-warn" : "bg-white/[0.07] text-white/70"}`}>{r.badge}</span>;
}

/** The note for a token known only by address (the bundle dashboard): its pair from the Elysium market read. */
export function PairRiskFor({ token, className }: { token: string; className?: string }) {
  const [pool, setPool] = useState<PoolLike | null>(null);
  useEffect(() => {
    let dead = false;
    setPool(null);
    void import("@/lib/elysium/market").then((m) => m.market<{ pool?: PoolLike }>(`token/${token.toLowerCase()}`)).then((d) => { if (!dead && d?.pool) setPool(d.pool); }).catch(() => {});
    return () => { dead = true; };
  }, [token]);
  return <PairRiskNote token={token} pool={pool} className={className} />;
}
