"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount, useChainId, useSwitchChain } from "wagmi";
import type { Address } from "viem";
import { ConnectWallet } from "@/components/ConnectWallet";
import { ChainLogo } from "@/components/ChainLogo";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { bridgeErrorText } from "@/lib/cctpRecovery";
import { ARC_CHAIN_ID, formatUsdc, type CctpLane } from "@/lib/cctp";
import { feeWallet, readFeeBalances, sweepOneToArc, SWEEP_DUST, type FeeBalance } from "@/lib/client/feeSweep";

type RowState = "idle" | "sweeping" | "done" | "error";

/** OWNER-ONLY: consolidate the platform fee wallet's USDC from every chain onto Arc. Fees accrue
 *  as USDC at the fee wallet on whatever chain each bridge touched; this bridges each balance to
 *  Arc (Circle-minted, fee-free, signed by the fee wallet). Shows nothing actionable unless the
 *  connected wallet IS the fee wallet. */
export function FeeSweep() {
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const { switchChainAsync } = useSwitchChain();
  const toast = useToast();

  const wallet = feeWallet();
  const isOwner = isConnected && !!wallet && !!address && address.toLowerCase() === wallet.toLowerCase();

  const [balances, setBalances] = useState<FeeBalance[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [state, setState] = useState<Record<number, RowState>>({});
  const [running, setRunning] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try { setBalances(await readFeeBalances()); } catch { setBalances([]); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const arc = balances?.find((b) => b.isArc) ?? null;
  const sweepable = (balances ?? []).filter((b) => !b.isArc && b.balance >= SWEEP_DUST);
  const totalSweepable = sweepable.reduce((s, b) => s + b.balance, 0n);

  const setRow = (id: number, s: RowState) => setState((m) => ({ ...m, [id]: s }));

  const sweep = useCallback(async (b: FeeBalance) => {
    if (!isOwner || !address) return;
    setRow(b.lane.id, "sweeping");
    try {
      if (walletChainId !== b.lane.id) await switchChainAsync({ chainId: b.lane.id });
      await sweepOneToArc({ src: b.lane, amount: b.balance, owner: address as Address });
      setRow(b.lane.id, "done");
      toast({ kind: "ok", text: `Swept ${formatUsdc(b.balance)} USDC from ${b.lane.name} → Arc (Circle is minting it).` });
    } catch (e: any) {
      setRow(b.lane.id, "error");
      toast({ kind: "err", text: bridgeErrorText(e) });
      throw e;
    }
  }, [isOwner, address, walletChainId, switchChainAsync, toast]);

  async function sweepAll() {
    setRunning(true);
    try {
      for (const b of sweepable) {
        if (state[b.lane.id] === "done") continue;
        try { await sweep(b); } catch { /* a rejection/failure stops the run */ break; }
      }
    } finally { setRunning(false); load(); }
  }

  return (
    <div className="glass space-y-3 p-4">
      <div>
        <h2 className="text-sm font-semibold text-fg">Sweep fees to Arc</h2>
        <p className="mt-0.5 text-[11px] leading-relaxed text-mut">
          Bridge fees collect as USDC at the fee wallet on whichever chain each bridge touched. This bridges
          each balance to Arc as native USDC, Circle mints it, nothing is custodied, no fee is taken.
        </p>
      </div>

      {!isConnected ? (
        <ConnectWallet />
      ) : !isOwner ? (
        <div className="rounded-lg border border-warn/25 bg-warn/[0.06] p-3 text-[11px] leading-relaxed text-warn">
          Connect the fee wallet{wallet ? <> <b className="font-mono">{shortAddr(wallet)}</b></> : ""} to sweep. The transfers can only be signed by that wallet.
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between rounded-lg border border-acc/25 bg-acc/[0.05] px-3 py-2.5 text-[12px]">
            <span className="flex items-center gap-2 font-semibold text-fg"><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={18} /> On Arc now</span>
            <span className="font-mono font-bold text-fg">{arc ? formatUsdc(arc.balance) : "-"} USDC</span>
          </div>

          {loading && !balances ? (
            <div className="py-4 text-center text-[11px] text-mut">Reading balances…</div>
          ) : sweepable.length === 0 ? (
            <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-center text-[11px] text-mut">
              Nothing to sweep. All fee balances are already on Arc (or below the 0.01 USDC dust floor).
            </div>
          ) : (
            <div className="divide-y divide-white/[0.04] overflow-hidden rounded-lg border border-white/[0.06]">
              {sweepable.map((b) => {
                const st = state[b.lane.id] ?? "idle";
                return (
                  <div key={b.lane.id} className="flex items-center gap-2 px-3 py-2 text-[12px]">
                    <ChainLogo chainKey={b.lane.key} size={18} />
                    <span className="flex-1 truncate font-semibold text-fg">{b.lane.name}</span>
                    <span className="font-mono text-mut">{formatUsdc(b.balance)} USDC</span>
                    <button onClick={() => sweep(b).catch(() => {})} disabled={running || st === "sweeping" || st === "done"}
                      className="shrink-0 rounded-lg border border-acc/40 bg-acc/10 px-2.5 py-1 text-[11px] font-semibold text-acc transition hover:bg-acc/20 disabled:opacity-50">
                      {st === "sweeping" ? "signing…" : st === "done" ? "swept ✓" : st === "error" ? "retry" : "Sweep → Arc"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button onClick={load} disabled={loading || running} className="btn-ghost flex-1">{loading ? "Refreshing…" : "Refresh"}</button>
            {sweepable.length > 1 && (
              <button onClick={sweepAll} disabled={running || totalSweepable < SWEEP_DUST} className="btn-primary flex-1">
                {running ? "Sweeping…" : `Sweep all (${formatUsdc(totalSweepable)} USDC)`}
              </button>
            )}
          </div>
          <p className="text-center text-[10px] leading-relaxed text-mut">
            One burn per chain, signed by the fee wallet. Circle mints each on Arc automatically.
          </p>
        </>
      )}
    </div>
  );
}
