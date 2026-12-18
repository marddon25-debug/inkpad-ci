"use client";
// Owner: is every Uni stock paired to and backed by its parent token? lib/mirrorsCheck.ts reads it all
// from the chains (token -> parent, hub mapping, decimals, vault listing + reserve >= supply, on-chain
// price vs the parent's live price) and this lists only what is wrong.
import { useCallback, useEffect, useState } from "react";
import type { PublicClient } from "viem";
import { getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import type { MirrorCheckRow } from "@/lib/mirrorsCheck";

export function OwnerMirrorsCheck() {
  const { cfg } = useChain();
  const show = cfg.chainId === 5042;
  const [rows, setRows] = useState<MirrorCheckRow[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const run = useCallback(async () => {
    setBusy(true);
    setErr("");
    try {
      const [E, C] = await Promise.all([import("@/lib/mirrorsDeploy"), import("@/lib/mirrorsCheck")]);
      const prices = await fetch(withBase("/api/mirror/prices"), { cache: "no-store" }).then((r) => r.json()).then((j) => (j?.prices ?? {}) as Record<string, number>).catch(() => ({}));
      const read = (id: number) => getPublicClient(wagmiConfig, { chainId: id }) as unknown as PublicClient;
      setRows(await C.checkMirrors({ plan: E.mirrorsPlan(), arc: read(5042), parent: (s) => read(E.CHAIN[s as "robinhood" | "bsc"].id), prices }));
    } catch (e) {
      setErr((e as Error)?.message?.slice(0, 200) ?? "check failed");
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => { if (show) void run(); }, [show, run]);
  if (!show) return null;
  const bad = (rows ?? []).filter((r) => r.issues.length);

  return (
    <div className="glass mb-4 space-y-2 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Uni stocks: paired and backed?</h2>
        <button type="button" disabled={busy} onClick={() => void run()} className="btn-sm text-[12px] text-mut underline disabled:opacity-40">{busy ? "Checking…" : "Check again"}</button>
      </div>
      <p className="hint">
        Read from the chains: each Uni token names its parent Robinhood Stock Token, the hub maps that parent back to it, decimals match, the vault
        lists the parent and holds at least the Uni token&apos;s supply, its on-chain price is fresh and within 3% of the parent&apos;s market.
      </p>
      {err && <p className="text-[12px] text-warn">{err}</p>}
      {rows && (
        <p className={bad.length ? "text-[12px] text-warn" : "text-[12px] text-up"}>
          {rows.length - bad.length}/{rows.length} clean{bad.length ? ` · ${bad.length} with issues` : " ✓"}
        </p>
      )}
      {bad.length > 0 && (
        <ul className="max-h-60 space-y-1 overflow-auto text-[11px]">
          {bad.map((r) => (
            <li key={r.symbol} className="rounded-lg bg-white/[0.02] px-2 py-1">
              <span className="font-semibold text-white">{r.mirrorSymbol}</span> <span className="text-mut">{r.issues.join(" · ")}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
