"use client";
// The Arc ⇄ EVM USDC bridge's live balance: USDC + Circle's allowance (one batched read), the
// chain's gas coin, and its gas price (cached 15 s per chain), on the shared live-balance store
// (lib/client/liveBalance.ts) - so it follows wallet switches, focus, visibility and our own
// transactions like every other balance on the site. Kept apart from liveBalance.ts so the
// STARKPad pages do not load the CCTP client.
import { useMemo } from "react";
import { estimateFeesPerGas } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import type { CctpLane } from "@/lib/cctp";
import { nativeBalance, usdcBalanceAndAllowance } from "./cctpBridge";
import { LIVE_EVERY, useBalanceEntry, type Live } from "./liveBalance";

const gp = new Map<number, { at: number; p: Promise<bigint> }>();
/** The price a wallet will be asked to pay per gas unit (maxFeePerGas, else gasPrice). */
export function gasPriceOn(chainId: number): Promise<bigint> {
  const hit = gp.get(chainId);
  if (hit && Date.now() - hit.at < 15_000) return hit.p;
  const p = estimateFeesPerGas(wagmiConfig, { chainId: chainId as never })
    .then((f) => (f as { maxFeePerGas?: bigint }).maxFeePerGas ?? (f as { gasPrice?: bigint }).gasPrice ?? 0n)
    .catch(() => { gp.delete(chainId); return 0n; });
  gp.set(chainId, { at: Date.now(), p });
  return p;
}

interface Raw { balance: string; allowance: string; gas: string | null; gasPrice: string }
export interface CctpBal { balance: bigint; allowance: bigint; gas: bigint | null; gasPrice: bigint }

export function useCctpBalance(lane: CctpLane, owner: string | null | undefined): Live<CctpBal> {
  const o = owner && /^0x[0-9a-fA-F]{40}$/.test(owner) ? owner : "";
  const live = useBalanceEntry<Raw>(o ? `cctp:${lane.id}:${o.toLowerCase()}` : null, {
    every: LIVE_EVERY.evm,
    tags: ["evm", o.toLowerCase(), `chain:${lane.id}`],
    read: async () => {
      const [ba, gas, price] = await Promise.all([
        usdcBalanceAndAllowance(lane, o),
        nativeBalance(lane.id, o).catch(() => null), // a hint: unread is null, never 0
        gasPriceOn(lane.id),
      ]);
      return { balance: ba.balance.toString(), allowance: ba.allowance.toString(), gas: gas === null ? null : gas.toString(), gasPrice: price.toString() };
    },
  });
  const v = live.value;
  const value = useMemo<CctpBal | null>(() => (v ? { balance: BigInt(v.balance), allowance: BigInt(v.allowance), gas: v.gas === null ? null : BigInt(v.gas), gasPrice: BigInt(v.gasPrice) } : null), [v]);
  return { ...live, value };
}
