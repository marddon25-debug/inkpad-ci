"use client";
// Solana token pages (UniPad's own program; SolanaMarket renders only where solanaLive(cfg)). The
// creator share accrues in the Market account; ClaimFees pays creator + treasury in ONE transaction.
import { useMemo } from "react";
import type { Address } from "@solana/kit";
import { solanaExplorerUrl, type SolanaConfig } from "@/lib/chains";
import { claimFeesIx, explainSolError, type MarketView } from "@/lib/sol/padSol";
import { prepareTx, signAndSendAll, type useSolanaWallet } from "@/lib/sol/wallet";
import { rpcFor } from "@/components/sol/SolWallet";
import { fromSolanaMarket } from "@/lib/client/creatorFees/solana";
import type { ClaimAction, ClaimResult } from "@/lib/client/creatorFees/types";
import { CreatorFeesCard } from "./CreatorFeesCard";

export function SolanaCreatorFees({ cfg, view: v, mint, symbol, w, solUsd, busyRef, onDone }: {
  cfg: SolanaConfig; view: MarketView; mint: string; symbol: string; w: ReturnType<typeof useSolanaWallet>; solUsd: number | null;
  busyRef?: React.MutableRefObject<boolean>; onDone?: () => void;
}) {
  const m = v.market;
  const view = useMemo(() => fromSolanaMarket({
    chain: cfg.key, mint, symbol, market: v.addresses.market, creator: m.creator, treasury: m.treasury,
    unclaimed: m.creatorFeesUnclaimed, allTime: m.creatorFees, solUsd, wallet: w.address,
  }), [cfg.key, mint, symbol, v.addresses.market, m.creator, m.treasury, m.creatorFeesUnclaimed, m.creatorFees, solUsd, w.address]);

  async function run(actions: ClaimAction[]): Promise<ClaimResult[]> {
    const out: ClaimResult[] = [];
    const programId = cfg.programId as Address;
    const rpc = rpcFor(cfg);
    for (const a of actions) {
      if (a.kind !== "solana") continue;
      if (busyRef?.current) { out.push({ id: a.id, label: a.label, ok: false, hash: "", error: "Another transaction is in progress." }); continue; }
      if (busyRef) busyRef.current = true;
      try {
        const signer = w.capture();
        const prepared = await prepareTx(rpc, programId, signer.address, [claimFeesIx(programId, a.market as Address, a.creator as Address, a.treasury as Address)]);
        const [ex] = await signAndSendAll({ rpc, programId, walletChain: cfg.walletChain, signer, prepared: [prepared] });
        out.push({ id: a.id, label: a.label, ok: true, hash: ex.signature });
      } catch (e) {
        out.push({ id: a.id, label: a.label, ok: false, hash: "", error: explainSolError(e) });
      } finally {
        if (busyRef) busyRef.current = false;
      }
    }
    return out;
  }

  return (
    <CreatorFeesCard
      view={view}
      run={run}
      blocked={w.wrongNetwork ? `Switch your wallet to ${cfg.label}.` : null}
      txUrl={(r) => (r.hash ? solanaExplorerUrl(cfg, "tx", r.hash) : null)}
      onDone={onDone}
    />
  );
}
