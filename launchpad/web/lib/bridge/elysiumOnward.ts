// USDC out of Elysium and on to another chain in ONE flow, with no UniPad fee anywhere:
//   1. the zero-fee fast exit (lib/bridge/fastExit.ts): the user's USDC is locked on Elysium and UniPad's reserve pays the
//      same amount to the user's OWN address on HyperEVM within seconds;
//   2. Circle's CCTP from HyperEVM to the chosen chain (lib/client/cctpBridge.ts burnUsdc), delivered by Circle's own
//      Forwarding Service, so the user needs no gas on the destination.
// What the user pays: gas for their own transactions (Elysium, then HyperEVM, both in HYPE), and Circle's delivery fee
// for step 2, which comes out of the amount and is shown as Circle's (a few cents: measured 2026-12-05 from HyperEVM,
// 0.017 USDC to Arc, 0.053 to Base, 0.065 to Arbitrum, 0.5-0.8 to Ethereum; Circle's transfer fee itself was 0).
// UniPad takes nothing on either step (the ordinary bridge fee is NOT charged here).
// Dark until NEXT_PUBLIC_ELYSIUM_USDC_ONWARD=1. PURE: no wallet, no network.
import { forwardBudget, maxFeeFor, type FeeSchedule, type TransferMode } from "@/lib/cctp";

export const ELYSIUM_ONWARD_FLAG = "NEXT_PUBLIC_ELYSIUM_USDC_ONWARD";
/** On only when the build sets the flag to "1". */
export const elysiumOnwardOn = (flag: string | undefined = process.env.NEXT_PUBLIC_ELYSIUM_USDC_ONWARD): boolean => flag === "1";

/** HyperEVM's CCTP lane (lib/generated/cctpChains.ts): where step 1 pays and step 2 burns. */
export const ONWARD_HOP_CHAIN = 999;
/** HYPE the user must hold on HyperEVM before the flow starts: step 2's approval + burn cost about 0.00003 HYPE at
 *  0.1 gwei; this leaves room for a busier block. Without it the USDC would arrive on HyperEVM with no way to move on. */
export const ONWARD_MIN_HOP_GAS_WEI = 2n * 10n ** 14n;

/** Whether the one-flow route applies to a selection: USDC leaving Elysium for USDC on another EVM chain Circle's CCTP
 *  serves (not HyperEVM itself: that is step 1 alone), with the fast exit's reserve running for USDC. */
export function onwardEligible(p: { on: boolean; dir: "in" | "out"; fromSymbol: string; toSymbol: string; toChainId: number; toVm: "evm" | "svm"; toIsCctpLane: boolean; reserveOn: boolean }): boolean {
  return p.on && p.dir === "out" && p.reserveOn && p.toVm === "evm" && p.toIsCctpLane && p.toChainId !== ONWARD_HOP_CHAIN
    && p.fromSymbol.toUpperCase() === "USDC" && p.toSymbol.toUpperCase() === "USDC";
}

export interface OnwardQuote {
  mode: TransferMode;
  /** Circle's transfer fee for the mode (0 on HyperEVM lanes today), and its delivery price with the 10% headroom the
   *  burn authorises (Circle keeps all of it). Both are Circle's; UniPad's share is 0. */
  circleTransferFee: bigint;
  circleDelivery: bigint;
  /** what the burn authorises Circle to take in all */
  maxFee: bigint;
  /** exactly what arrives on the destination */
  receive: bigint;
}
/**
 * The quote for step 2 on `amount` (what step 1 pays out, in USDC base units), from Circle's live fee schedule for the
 * lane. Standard finality when Circle delivers on it (HyperEVM finalises in seconds, and standard carries no transfer
 * fee), else fast. null = Circle doesn't deliver on this lane right now, or the amount doesn't cover its fee: the page
 * then doesn't offer the flow rather than strand USDC on HyperEVM.
 */
export function onwardQuote(amount: bigint, fees: FeeSchedule | null | undefined): OnwardQuote | null {
  if (!fees || amount <= 0n) return null;
  const mode: TransferMode | null = fees.forward.standard ? "standard" : fees.fastBps != null && fees.forward.fast ? "fast" : null;
  if (!mode) return null;
  const bps = mode === "standard" ? fees.standardBps : fees.fastBps!;
  const circleTransferFee = maxFeeFor(amount, bps);
  const circleDelivery = forwardBudget(fees.forward[mode]!);
  const maxFee = circleTransferFee + circleDelivery;
  if (maxFee >= amount) return null;
  return { mode, circleTransferFee, circleDelivery, maxFee, receive: amount - maxFee };
}

/** Where one flow stands. Saved in the browser so a refresh picks it up. */
export type OnwardStep =
  | "opening"     // step 1's order is being signed
  | "waiting"     // locked on Elysium, waiting for the reserve's payout on HyperEVM
  | "paid"        // paid on HyperEVM: step 2 is ready to sign
  | "burning"     // step 2 is being signed / mined
  | "delivering"  // burned on HyperEVM, Circle is delivering
  | "arrived"     // Circle reports it delivered on the destination
  | "refunded";   // step 1 wasn't paid in time: the USDC is back on Elysium, nothing else happened
export interface OnwardFlow {
  id: string; at: number; owner: string; amount: string; toChainId: number; toName: string;
  step: OnwardStep; orderId?: string; openHash?: string; burnTx?: string; received?: string; note?: string;
}
export const onwardDone = (s: OnwardStep): boolean => s === "arrived" || s === "refunded";
/** What the page says for each step (no promise before the chain says so: "arrived" only once Circle reports delivery). */
export function onwardLine(f: Pick<OnwardFlow, "step" | "toName">): string {
  switch (f.step) {
    case "opening": return "Step 1 of 2: confirm in your wallet (Elysium).";
    case "waiting": return "Step 1 of 2: locked on Elysium, waiting for the payout on HyperEVM (seconds).";
    case "paid": return `Step 1 done: paid on HyperEVM, no fee. Step 2 of 2: send it to ${f.toName}.`;
    case "burning": return "Step 2 of 2: confirm in your wallet (HyperEVM).";
    case "delivering": return `Step 2 of 2: sent from HyperEVM, Circle is delivering it on ${f.toName}.`;
    case "arrived": return `Arrived on ${f.toName}.`;
    case "refunded": return "Step 1 wasn't paid in time, so it came back to your Elysium wallet. Nothing else was sent.";
  }
}
