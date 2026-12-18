"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { useToast } from "@/components/Toast";
import { bridgeErrorText } from "@/lib/cctpRecovery";
import { fmtUsdc6 } from "@/lib/referralPool";
import { readPoolView, claimFromPool, type PoolView } from "@/lib/client/referralPool";

/** Referrer-facing: withdraw your earned share from the on-chain ReferralPool (Arc). Shows only
 *  when the pool is live and you have something owed; a sub-$10 balance shows how much more to go. */
export function ReferralWithdraw() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [view, setView] = useState<PoolView | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!address) { setView(null); return; }
    try { setView(await readPoolView(address)); } catch { setView(null); }
  }, [address]);
  useEffect(() => { load(); }, [load]);

  // readPoolView resolves the live pool address itself (runtime-set after a browser deploy, else
  // env); when it isn't live, `view.live` is false and this renders nothing.
  if (!isConnected || !view || !view.live) return null;

  const { claimable, cumulative, minClaim, rootStale } = view;
  const owedRaw = cumulative; // total earned published; what's left = claimable (0 if below min / claimed)
  const nothingYet = cumulative === 0n;
  const belowMin = claimable === 0n && !nothingYet && !rootStale;

  async function withdraw() {
    if (!address) return;
    setBusy(true);
    try {
      await claimFromPool(address);
      toast({ kind: "ok", text: "Withdrawn to your wallet on Arc." });
      await load();
    } catch (e: any) { toast({ kind: "err", text: bridgeErrorText(e) }); }
    finally { setBusy(false); }
  }

  return (
    <div className="glass border-up/30 p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <div className="label">Withdraw your earnings</div>
        <button onClick={load} className="text-[11px] text-mut transition hover:text-acc">refresh</button>
      </div>
      {claimable > 0n ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-display text-2xl font-extrabold tabular-nums text-up">{fmtUsdc6(claimable)} USDC</div>
            <div className="text-[11px] text-mut">available to withdraw on Arc, to your wallet</div>
          </div>
          <button onClick={withdraw} disabled={busy} className="btn-primary px-4 py-2 text-sm disabled:opacity-50">{busy ? "Withdrawing…" : "Withdraw"}</button>
        </div>
      ) : rootStale ? (
        <p className="text-sm text-mut">Your latest earnings are queued, they become withdrawable after the next payout publish. Check back shortly.</p>
      ) : belowMin ? (
        <p className="text-sm text-mut">You&apos;ve earned {fmtUsdc6(owedRaw)} USDC. Withdrawals start at {fmtUsdc6(minClaim)} USDC, a bit more to go.</p>
      ) : (
        <p className="text-sm text-mut">Nothing to withdraw yet. Your 20% of the fees from the people you refer appears here, withdrawable from {fmtUsdc6(minClaim)} USDC.</p>
      )}
      <p className="mt-2 text-[10px] text-mut">Paid from the platform pool on Arc. You sign one transaction; no funds or keys are ever held for you.</p>
    </div>
  );
}
