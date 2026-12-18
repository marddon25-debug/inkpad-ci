// TON adapter (UniPad TON curve, contracts/ton/src/curve.tact `receive(msg: ClaimFees)`). Pure.
//
// Mechanics: the creator's share of each trade fee accrues in the curve (`creatorFees`). ClaimFees
// (lib/ton/core.ts claimFeesBody) pays each bucket (creator, platform) only when it holds at least
// 0.01 TON; a smaller bucket stays and keeps accruing. Anyone may send it; the message carries
// 0.05 TON for gas, the same as TonMarket's existing "Pay them out".
// After graduation trading moves to STON.fi and no new creator fees accrue in the curve.
import { fmtWei } from "@/lib/format";
import { sameAddr, type CreatorFeesView } from "./types";

export const TON_PAYOUT_FLOOR = 10_000_000n; // 0.01 TON, per bucket
export const TON_CLAIM_GAS = 50_000_000n; // 0.05 TON, what TonMarket's claim attaches
export const TON_MAX_MESSAGES = 4; // per TonConnect transaction (the common wallet limit)

export interface TonFeesInput {
  chain: string;
  curve: string;
  symbol: string;
  creator: string;
  /** nanoTON waiting for the creator in the curve. */
  creatorFees: bigint;
  graduated: boolean;
  /** USD per TON; null = no live price. */
  tonUsd: number | null;
  wallet: string | null | undefined;
  /** TON friendly addresses differ by flags: the caller passes its own equality (Address.equals). */
  same?: (a: string, b: string) => boolean;
}

export function tonWhyNothing(i: Pick<TonFeesInput, "creatorFees" | "graduated">): string {
  if (i.creatorFees > 0n && i.creatorFees < TON_PAYOUT_FLOOR) return `Accrues in the curve on every trade. Pays out once at least 0.01 TON is waiting (now ${fmtWei(i.creatorFees, 9, "TON")}).`;
  if (i.graduated) return "Graduated: trading moved to STON.fi, so no new creator fees accrue in the curve.";
  return "Accrues in the curve on every trade. Nothing waiting yet.";
}

export function fromTonMarket(i: TonFeesInput): CreatorFeesView {
  const eq = i.same ?? sameAddr;
  const claimable = i.creatorFees >= TON_PAYOUT_FLOOR;
  const usd = i.creatorFees === 0n ? 0 : i.tonUsd !== null && i.tonUsd > 0 ? (Number(i.creatorFees) / 1e9) * i.tonUsd : null;
  return {
    chain: i.chain, token: i.curve, symbol: i.symbol,
    isRecipient: !!i.wallet && eq(i.wallet, i.creator),
    readable: true, unread: [],
    items: claimable
      ? [{ source: "trade-fee", asset: "TON", symbol: "TON", amountRaw: String(i.creatorFees), decimals: 9, usd, claim: { kind: "ton", id: `claim:${i.curve}`, label: `Claim fees (${i.symbol})`, to: i.curve, amount: String(TON_CLAIM_GAS) } }]
      : [],
    earned: null,
    claimed: null,
    whyNothing: claimable ? null : tonWhyNothing(i),
    notes: ["Claiming also pays the platform's bucket when it holds 0.01 TON or more. The 0.05 TON sent covers gas."],
  };
}
