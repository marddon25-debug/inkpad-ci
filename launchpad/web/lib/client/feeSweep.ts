"use client";
// OWNER fee sweep: consolidate the platform fee wallet's USDC - which accrues on whatever chain
// each bridge touches (CCTP source, Relay destination, LI.FI collection) - onto Arc as native
// USDC. Every transfer is a CCTP burn signed by the FEE WALLET itself (the owner), with Circle
// forwarding the mint to Arc, so nothing is custodied and no gas is needed on Arc. No platform fee
// is taken (the recipient is the fee wallet - charging it would just self-transfer the fee and
// strand it on the source chain), via burnUsdc's skipPlatformFee. Owner-only: the burns can only be
// signed by the fee wallet, so a non-owner can read balances but can sweep nothing.
import type { Address, Hex } from "viem";
import {
  ARC_CHAIN_ID, ARC_DOMAIN, ARC_LANE, forwardBudget, maxFeeFor, type CctpLane, type TransferMode,
} from "@/lib/cctp";
import { bridgeFeeRecipient } from "@/lib/bridge/fee";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { burnUsdc, fetchFees, registerBurn, usdcBalance, verifyLane } from "@/lib/client/cctpBridge";

/** The platform fee wallet (0xa627…4444). null = no fee wallet configured (fail closed). */
export function feeWallet(): Address | null {
  return bridgeFeeRecipient();
}

export interface FeeBalance { lane: CctpLane; balance: bigint; isArc: boolean }

/** Every chain the fee wallet might hold USDC on, with its live balance - Arc first (already
 *  home), then each CCTP lane. Reads are independent and best-effort; an unreadable chain comes
 *  back as 0 rather than failing the whole sweep view. */
export async function readFeeBalances(): Promise<FeeBalance[]> {
  const w = feeWallet();
  if (!w) return [];
  const lanes: CctpLane[] = [ARC_LANE, ...CCTP_SOURCE_CHAINS];
  const out = await Promise.all(lanes.map(async (lane) => {
    const balance = await usdcBalance(lane, w).catch(() => 0n);
    return { lane, balance, isArc: lane.id === ARC_CHAIN_ID };
  }));
  return out;
}

/** Dust floor: don't offer to sweep less than 0.01 USDC - the gas would exceed it. */
export const SWEEP_DUST = 10_000n; // 0.01 USDC (6dp)

export interface SweepRow { src: CctpLane; amount: bigint; owner: Address; onStep?: (s: string) => void }

/** Bridge the fee wallet's whole balance on ONE source chain to Arc, fee-free, Circle-minted.
 *  The connected wallet MUST be the fee wallet (it signs the burn); returns the burn hash. */
export async function sweepOneToArc(r: SweepRow): Promise<Hex> {
  const w = feeWallet();
  if (!w || r.owner.toLowerCase() !== w.toLowerCase()) throw new Error("Connect the fee wallet to sweep.");
  if (r.src.id === ARC_CHAIN_ID) throw new Error("Already on Arc.");
  const lane = await verifyLane(r.src, ARC_LANE);
  if (!lane.ok) throw new Error(lane.reason || `The USDC lane from ${r.src.name} to Arc isn't open right now.`);
  const fees = await fetchFees(r.src.domain, ARC_DOMAIN);
  const mode: TransferMode = fees.fastBps != null ? "fast" : "standard";
  const bps = mode === "fast" ? fees.fastBps ?? fees.standardBps : fees.standardBps;
  const fwd = fees.forward[mode];
  const deliveryBudget = fwd ? forwardBudget(fwd) : 0n;
  const forward = !!fwd;
  // No platform fee on a sweep, so the whole balance is the burn amount.
  const maxFee = maxFeeFor(r.amount, bps) + (forward ? deliveryBudget : 0n);
  if (maxFee >= r.amount) throw new Error(`The ${r.src.name} balance is too small to cover the transfer fee.`);

  let recorded: Hex | null = null;
  const out = await burnUsdc({
    src: r.src, dst: ARC_LANE, amount: r.amount, recipient: w, mode, maxFee, approval: "exact",
    forward, skipPlatformFee: true,
    onStep: (s) => r.onStep?.(s),
    onHash: (h) => { recorded = h; registerBurn(r.src.domain, ARC_DOMAIN, h).catch(() => {}); },
  });
  return out.status === "burned" ? out.hash : (recorded ?? out.hash);
}
