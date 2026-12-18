"use client";
// Bulk USDC bridge to/from Arc over Circle's CCTP V2 - the piece the LI.FI bulk tool can't do
// (LI.FI doesn't route Arc). One connected wallet -> up to N recipients on the other chain, each a
// separate burn signed by the user (we never hold keys). Every transfer asks CIRCLE to mint on the
// destination (`forward`), so funding a batch of fresh Arc wallets needs no gas on those wallets -
// that is the whole point of the feature. Each burn is also registered with our server queue, so a
// closed tab never strands a transfer: the mint lands by Circle's forwarder or our relayer either way.
//
// Thin orchestration over the audited single-bridge core (burnUsdc). No new signing path, no new
// money math - the per-row max fee and the platform fee are computed exactly as the single bridge.
import type { Address, Hex } from "viem";
import {
  ARC_LANE, forwardBudget, formatUsdc, maxFeeFor, type CctpLane, type FeeSchedule, type TransferMode,
} from "@/lib/cctp";
import {
  burnUsdc, fetchFees, quoteFee, registerBurn, txUrl, usdcBalanceAndAllowance, verifyLane,
  type ApprovalMode, type LaneCheck,
} from "@/lib/client/cctpBridge";
import { recordBridge, updateBridge } from "@/lib/client/bridgeHistory";
import { reportBridgeBurn } from "@/lib/client/referral";

/** The protocol max fee Circle may take on a burn of `burnAmount`, plus the delivery budget when
 *  Circle is minting (forwarding). PURE - the node test checks it against the single bridge's math. */
export function arcRowMaxFee(burnAmount: bigint, bps: number, deliveryBudget: bigint): bigint {
  return maxFeeFor(burnAmount, bps) + deliveryBudget;
}

/** The finality bps for a mode, falling back to standard when the lane doesn't offer fast. */
export function laneBps(fees: FeeSchedule, mode: TransferMode): number {
  return mode === "fast" ? fees.fastBps ?? fees.standardBps : fees.standardBps;
}

export interface ArcBulkPreflight {
  lane: LaneCheck;
  fees: FeeSchedule;
  /** The mode actually usable on this lane (fast where offered, else standard). */
  mode: TransferMode;
  /** True when Circle will mint on the destination for us (no gas needed on the recipient). */
  forward: boolean;
  balance: bigint;
  allowance: bigint;
}

/** Verify the lane both ends, read the live fee schedule, and read the sender's USDC balance +
 *  Circle-messenger allowance - everything the UI needs to size the batch and count prompts before
 *  a single signature. Throws with the single bridge's own messages on an unusable lane. */
export async function arcBulkPreflight(src: CctpLane, dst: CctpLane, owner: string): Promise<ArcBulkPreflight> {
  const [lane, fees, bal] = await Promise.all([
    verifyLane(src, dst),
    fetchFees(src.domain, dst.domain),
    usdcBalanceAndAllowance(src, owner),
  ]);
  if (!lane.ok) throw new Error(lane.reason || `This USDC lane between ${src.name} and ${dst.name} isn't open right now.`);
  const mode: TransferMode = fees.fastBps != null ? "fast" : "standard";
  const fwd = fees.forward[mode];
  return { lane, fees, mode, forward: !!fwd, balance: bal.balance, allowance: bal.allowance };
}

export interface ArcBulkRow {
  src: CctpLane;
  dst: CctpLane;
  /** What the sender parts with for THIS recipient (platform fee comes out of it, the rest burns). */
  amount: bigint;
  recipient: Address;
  mode: TransferMode;
  fees: FeeSchedule;
  /** "unlimited" on the first row approves once so the rest skip the approval prompt. */
  approval: ApprovalMode;
  owner: string;
  onStep?: (s: string) => void;
}

/** Bridge USDC to ONE recipient on the destination. Returns the burn hash. Records the transfer in
 *  the unified history (pending -> settles when the burn is confirmed), registers it with the
 *  server queue so the mint lands even if the tab closes, and reports the referral credit. */
export async function arcBulkSendOne(r: ArcBulkRow): Promise<Hex> {
  const bps = laneBps(r.fees, r.mode);
  const { burn: burnAmount } = quoteFee(r.amount, r.owner); // the same fee burnUsdc takes (none for the owner)
  const fwd = r.fees.forward[r.mode];
  const deliveryBudget = fwd ? forwardBudget(fwd) : 0n;
  const forward = !!fwd; // Circle mints on the destination - fresh recipients need no gas
  const maxFee = arcRowMaxFee(burnAmount, bps, forward ? deliveryBudget : 0n);
  const owner = r.owner;

  const out = await burnUsdc({
    src: r.src, dst: r.dst, amount: r.amount, recipient: r.recipient, mode: r.mode, maxFee, approval: r.approval, forward,
    onStep: (s) => r.onStep?.(s),
    onHash: (h) => {
      registerBurn(r.src.domain, r.dst.domain, h).catch(() => {}); // server queue finalizes after the tab closes
      recordBridge({
        id: h, engine: "cctp",
        fromChain: r.src.name, fromSymbol: "USDC", toChain: r.dst.name, toSymbol: "USDC",
        amount: formatUsdc(r.amount), status: "pending",
        txUrl: txUrl(r.src, h),
        note: forward ? `Circle mints on ${r.dst.name}` : undefined,
      });
    },
  });

  // Both outcomes carry the burn hash. A confirmed burn settles the history row (the destination
  // mint then lands by Circle's forwarder / our relayer); a slow-to-mine burn stays pending and
  // is picked up by the poll. The money is on its way either way.
  const hash = out.hash;
  updateBridge(hash, { status: out.status === "burned" ? "done" : "pending" });
  reportBridgeBurn({ trader: owner, src: r.src.domain, txHash: hash });
  return hash;
}

export { ARC_LANE };
