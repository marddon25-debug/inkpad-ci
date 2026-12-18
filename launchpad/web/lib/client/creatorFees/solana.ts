// Solana adapter (UniPad's own program, lib/sol/padSol.ts). Pure. Only used where solanaLive(cfg):
// SolanaMarket returns early for a chain that is not live, and the card mounts after that check.
//
// Mechanics: the creator's share of each trade fee accrues in the Market account
// (`creator_fees_unclaimed`, lifetime `creator_fees`); the ClaimFees instruction (claimFeesIx) pays
// the market's creator AND treasury their unclaimed fees in one transaction. Anyone may send it.
import { sameAddr, type CreatorFeesView } from "./types";

export const LAMPORTS_DECIMALS = 9;

export interface SolanaFeesInput {
  chain: string;
  mint: string;
  symbol: string;
  market: string;
  creator: string;
  treasury: string;
  unclaimed: bigint;
  allTime: bigint;
  /** USD per SOL; null = no live price. */
  solUsd: number | null;
  wallet: string | null | undefined;
}

const usdOf = (raw: bigint, usd: number | null) => (raw === 0n ? 0 : usd !== null && usd > 0 ? (Number(raw) / 1e9) * usd : null);

export function fromSolanaMarket(i: SolanaFeesInput): CreatorFeesView {
  const items = i.unclaimed > 0n
    ? [{
        source: "trade-fee" as const, asset: "SOL", symbol: "SOL", amountRaw: String(i.unclaimed), decimals: LAMPORTS_DECIMALS, usd: usdOf(i.unclaimed, i.solUsd),
        claim: { kind: "solana" as const, id: `claim:${i.market}`, label: `Claim fees (${i.symbol})`, market: i.market, creator: i.creator, treasury: i.treasury },
      }]
    : [];
  const claimedRaw = i.allTime >= i.unclaimed ? i.allTime - i.unclaimed : 0n;
  return {
    chain: i.chain, token: i.mint, symbol: i.symbol,
    isRecipient: sameAddr(i.wallet, i.creator),
    readable: true, unread: [],
    items,
    earned: [{ asset: "SOL", symbol: "SOL", amountRaw: String(i.allTime), decimals: LAMPORTS_DECIMALS, usd: usdOf(i.allTime, i.solUsd) }],
    claimed: [{ asset: "SOL", symbol: "SOL", amountRaw: String(claimedRaw), decimals: LAMPORTS_DECIMALS, usd: usdOf(claimedRaw, i.solUsd) }],
    whyNothing: items.length ? null : "Accrues in the market on every trade. Nothing waiting yet.",
    notes: ["Claiming also pays the treasury its unclaimed share in the same transaction."],
  };
}
