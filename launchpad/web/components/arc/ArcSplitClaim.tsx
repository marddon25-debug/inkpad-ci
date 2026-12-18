"use client";
// Holder claim of an Arc launch's creator-tax split dividends (ArcSplitVault). Rendered ONLY when
// NEXT_PUBLIC_ARC_TAX_SPLIT=1 (lib/arcTaxSplit.ts); reads /api/arc/split, claims through the vault.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { formatUnits, getAddress, type Address } from "viem";
import { useToast } from "@/components/Toast";
import { claimArcSplitClient } from "@/lib/client/arcV4SplitLaunch";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { ClaimAsStock } from "@/components/arc/ClaimAsStock";
import { fmtWei } from "@/lib/format";

interface SplitView {
  configured?: boolean;
  vault: string | null;
  holdersBps: number;
  creatorBps: number;
  marketingBps: number;
  claimableUsdc: string;
  claimableToken: string;
}

export function ArcSplitClaim({ token, symbol }: { token: string; symbol: string }) {
  const { address } = useAccount();
  const toast = useToast();
  const [view, setView] = useState<SplitView | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const q = new URLSearchParams({ token, ...(address ? { holder: address } : {}) });
    const res = await fetch(`/api/arc/split?${q}`, { cache: "no-store" }).catch(() => null);
    const j = res && res.ok ? ((await res.json()) as SplitView) : null;
    setView(j && j.vault ? j : null);
  }, [token, address]);

  useEffect(() => { void load(); }, [load]);

  if (!view || !view.vault) return null;
  const q = BigInt(view.claimableUsdc || "0");
  const t = BigInt(view.claimableToken || "0");
  const pct = (b: number) => `${(b / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

  async function claim() {
    if (!view?.vault) return;
    setBusy(true);
    try {
      await claimArcSplitClient(getAddress(view.vault) as Address);
      toast({ kind: "ok", text: "Dividends claimed." });
      await load();
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message : "Claim failed." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card mt-3 p-4">
      <div className="label mb-2">Creator tax split</div>
      <p className="text-[12px] text-mut">
        Holders {pct(view.holdersBps)} · creator {pct(view.creatorBps)} · marketing {pct(view.marketingBps)}
      </p>
      {address ? (
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="font-mono text-[12px]">
            {fmtWei(q, 6, "USDC")} · {fmtWei(t, 18, symbol)}
          </span>
          <button type="button" className="btn" disabled={busy} onClick={claim}>
            {busy ? "Claiming…" : "Claim"}
          </button>
        </div>
      ) : (
        <p className="mt-2 text-[11px] text-mut">Connect a wallet to see your dividends.</p>
      )}
      <ClaimAsStock chainId={ARC_MAINNET_CHAIN_ID} claimable={q} claim={() => claimArcSplitClient(getAddress(view.vault!) as Address)} onDone={load} />
    </div>
  );
}
