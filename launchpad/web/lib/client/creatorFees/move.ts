// Sui / Aptos adapter. Pure.
//
// Mechanics (contracts/sui/pad_launch/sources/launchpad.move, contracts/aptos/pad_launch_v3/
// sources/launchpad.move `pay_fee`): the creator's share of the trade fee is PAID OUT inside every
// buy and sell, to the creator (route mode 0), the reassigned receiver (mode 1) or the community
// epoch (mode 2). Nothing accrues for the creator, so there is never anything to claim.
//  - Sui: `Market.creator_fees` is the lifetime creator share (counted in every mode): earned = claimed.
//  - Aptos: the market keeps no counter (only `Trade.creator_fee` events); not summed here: "-".
import { sameAddr, type CreatorFeesView, type FeeTotal } from "./types";

export interface MoveFeesInput {
  vm: "sui" | "aptos";
  chain: string;
  token: string;
  symbol: string;
  creator: string;
  /** rewards_route (lib/move/communityRewards.ts); null = this package has no route (always the creator). */
  route: { mode: 0 | 1 | 2; receiver: string } | null;
  /** Lifetime creator share in the native coin's raw units; null = not readable. */
  earnedRaw: string | null;
  nativeSymbol: string;
  nativeDecimals: number;
  /** USD per whole native coin; null = no price (test networks). */
  unitUsd: number | null;
  wallet: string | null | undefined;
}

export function moveWhyNothing(i: Pick<MoveFeesInput, "route" | "creator" | "wallet">): string {
  if (i.route?.mode === 2) return "Your creator fee goes to the holders (community mode), inside every trade. Nothing waits.";
  if (i.route?.mode === 1 && !sameAddr(i.wallet, i.route.receiver)) return "Your creator fee is paid to the reassigned receiver inside every trade. Nothing waits.";
  return "Paid to you inside every trade. Nothing waits to be claimed.";
}

export function fromMoveMarket(i: MoveFeesInput): CreatorFeesView {
  const receiver = i.route?.mode === 1 ? i.route.receiver : null;
  const isRecipient = !!i.wallet && (sameAddr(i.wallet, i.creator) || (receiver !== null && sameAddr(i.wallet, receiver)));
  let earned: FeeTotal[] | null = null;
  if (i.earnedRaw !== null) {
    const whole = Number(BigInt(i.earnedRaw)) / 10 ** i.nativeDecimals;
    earned = [{ asset: i.nativeSymbol, symbol: i.nativeSymbol, amountRaw: i.earnedRaw, decimals: i.nativeDecimals, usd: i.unitUsd !== null && i.unitUsd > 0 ? whole * i.unitUsd : BigInt(i.earnedRaw) === 0n ? 0 : null }];
  }
  const notes: string[] = [];
  if (i.vm === "aptos") notes.push("Aptos keeps no running total of creator fees on chain, so earned to date is not shown here.");
  if (i.vm === "sui" && earned) notes.push("Earned counts the creator share of every trade, valued at today's price.");
  return {
    chain: i.chain, token: i.token, symbol: i.symbol, isRecipient,
    readable: true, unread: [],
    items: [],
    earned,
    // paid inside the trade: everything earned has been paid out
    claimed: earned,
    whyNothing: moveWhyNothing(i),
    notes,
  };
}
