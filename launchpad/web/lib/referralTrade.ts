import { decodeEventLog, keccak256, toHex, type Address } from "viem";
import { REFERRAL_FEE_SHARE_PCT } from "@/lib/bridge/fee";

// ── TRADE REFERRALS: the referrer earns 20% of the APP FEE their referees pay on Arc launchpad
// trades (buys AND sells), attributed ENTIRELY off-chain from the chain's own events - no panel
// edits, no extra gas. This is the PURE half (no server-only, no KV, no wagmi): the event the
// PadFeeRouter emits, how a fee amount becomes the referrer's owed share, and the bind rules.
// lib/server/referralAttribution.ts does the paced getLogs + KV; lib/server/referrals.ts credits.
//
// THE EVENT. contracts/src/PadFeeRouter.sol takes the app fee atomically in the same transaction
// as the trade and emits, inside `_payFee`:
//
//     event AppFeeTaken(address indexed asset, address indexed trader, uint256 amount);
//
// `trader` is `msg.sender` of the router call (the EOA / smart account that traded), `asset` is
// the quote the fee was taken in, `amount` is the fee in that asset's own units. Verified live on
// Arc mainnet (2026-10-22): the router at 0xc832cD4a… has emitted real AppFeeTaken logs
// (e.g. tx 0x97a8…04bc logIdx 33: asset 0x3600… USDC, amount 15000 = 0.015 USDC), and both live
// routers report feeRecipient = the platform owner 0xa627…4444. So the event gives us the trader
// AND the fee per trade, which is exactly what attribution needs.

/** The one AppFeeTaken event, as the contract declares it. */
export const APP_FEE_TAKEN_ABI = [
  {
    type: "event",
    name: "AppFeeTaken",
    anonymous: false,
    inputs: [
      { name: "asset", type: "address", indexed: true },
      { name: "trader", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
    ],
  },
] as const;

/** topic0 of AppFeeTaken(address,address,uint256) - the getLogs filter. */
export const APP_FEE_TAKEN_TOPIC0 = keccak256(toHex("AppFeeTaken(address,address,uint256)"));

/**
 * THE RATE, as a PERCENT of the fee. The one shared share (REFERRAL_FEE_SHARE_PCT = 20) the bridge
 * uses too: here the base is the trade's app fee, so 20 reads as a straight 20% of it; on the
 * bridge the same 20% is applied to the bridge fee and expressed as bps of the amount
 * (bridgeReferralBps). One meaning - "a fifth of the platform's fee goes to whoever sent the user".
 */
export const TRADE_REFERRAL_PERCENT = REFERRAL_FEE_SHARE_PCT; // 20 (%)

/** A fee amount (raw on-chain units) in human units of its quote asset. */
export function feeHumanUnits(amount: bigint, decimals: number): number {
  if (amount <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return 0;
  return Number(amount) / 10 ** decimals;
}

/** The referrer's owed share of ONE trade: 20% of the app fee (in the fee's own asset units).
 *  Pure arithmetic on the human fee - the single place the 20% lives for trades. */
export function tradeReferralShare(feeHuman: number): number {
  if (!(feeHuman > 0) || !isFinite(feeHuman)) return 0;
  return (feeHuman * TRADE_REFERRAL_PERCENT) / 100;
}

/** The dedup key for one fee event: the transaction AND the log's index within it. One trade can
 *  take the fee more than once (a bundle), so the tx alone is not enough. */
export function feeEventKey(txHash: string, logIndex: number): string {
  return `${txHash.toLowerCase()}:${logIndex}`;
}

export interface DecodedAppFee {
  asset: string; // lowercase
  trader: string; // lowercase
  amount: bigint;
}

/** Decode one AppFeeTaken log into { asset, trader, amount }, or null if it is not that event.
 *  The amount is the CHAIN's, never a caller's - a referral reward is value. */
export function decodeAppFeeTaken(log: { data: `0x${string}`; topics: [signature: `0x${string}`, ...args: `0x${string}`[]] | string[] }): DecodedAppFee | null {
  try {
    const topics = log.topics as [`0x${string}`, ...`0x${string}`[]];
    if (!topics.length || topics[0].toLowerCase() !== APP_FEE_TAKEN_TOPIC0.toLowerCase()) return null;
    const ev = decodeEventLog({ abi: APP_FEE_TAKEN_ABI, data: log.data, topics });
    if (ev.eventName !== "AppFeeTaken") return null;
    const a = ev.args as { asset: Address; trader: Address; amount: bigint };
    return { asset: a.asset.toLowerCase(), trader: a.trader.toLowerCase(), amount: a.amount };
  } catch {
    return null;
  }
}

// ── PLATFORM-FEE REFERRALS: the referrer also earns 20% of the PLATFORM fee the hook takes from
// their referee's trade (the 1% buy/sell fee, any anti-snipe premium, the platform's share of the
// creator tax). The Arc dyn-fee hooks emit, in the same tx as the router's AppFeeTaken:
//
//     event FeeTaken(PoolId indexed id, address indexed token, Currency currency, uint256 toPlatform, uint256 toCreator);
//
// `currency` is the swap's unspecified side: USDC on a sell (credited as-is), the LAUNCH TOKEN on an
// exact-input buy - valued in USDC at that swap's own price, from the PoolManager's Swap log
// (|usdc delta| / |token delta|) in the same tx and pool.

export const HOOK_FEE_TAKEN_ABI = [
  {
    type: "event",
    name: "FeeTaken",
    anonymous: false,
    inputs: [
      { name: "id", type: "bytes32", indexed: true },
      { name: "token", type: "address", indexed: true },
      { name: "currency", type: "address", indexed: false },
      { name: "toPlatform", type: "uint256", indexed: false },
      { name: "toCreator", type: "uint256", indexed: false },
    ],
  },
] as const;

export const HOOK_FEE_TAKEN_TOPIC0 = keccak256(toHex("FeeTaken(bytes32,address,address,uint256,uint256)"));

export interface DecodedHookFee {
  poolId: string; // lowercase bytes32
  token: string; // lowercase
  currency: string; // lowercase
  toPlatform: bigint;
}

export function decodeHookFeeTaken(log: { data: `0x${string}`; topics: string[] }): DecodedHookFee | null {
  try {
    const topics = log.topics as [`0x${string}`, ...`0x${string}`[]];
    if (!topics.length || topics[0].toLowerCase() !== HOOK_FEE_TAKEN_TOPIC0.toLowerCase()) return null;
    const ev = decodeEventLog({ abi: HOOK_FEE_TAKEN_ABI, data: log.data, topics });
    if (ev.eventName !== "FeeTaken") return null;
    const a = ev.args as { id: `0x${string}`; token: Address; currency: Address; toPlatform: bigint };
    return { poolId: a.id.toLowerCase(), token: a.token.toLowerCase(), currency: a.currency.toLowerCase(), toPlatform: a.toPlatform };
  } catch {
    return null;
  }
}

/** The platform fee in USDC raw units. A USDC fee is itself; a token fee is priced at the swap's own
 *  |usdc| / |token| deltas. Returns 0n when it cannot be priced (never guessed). */
export function platformFeeInUsdc(fee: { currency: string; token: string; toPlatform: bigint }, swap: { usdcAbs: bigint; tokenAbs: bigint } | null): bigint {
  if (fee.toPlatform <= 0n) return 0n;
  if (fee.currency !== fee.token) return fee.toPlatform; // already in the quote (USDC)
  if (!swap || swap.tokenAbs <= 0n || swap.usdcAbs <= 0n) return 0n;
  return (fee.toPlatform * swap.usdcAbs) / swap.tokenAbs;
}

/** Which trader paid a hook fee: the router's AppFeeTaken in the SAME tx nearest by log index (a
 *  bundle tx carries several trades; each fee pairs with its own router call). Null if none. */
export function pairTrader(feeLogIndex: number, appFees: readonly { logIndex: number; trader: string }[]): string | null {
  let best: { d: number; trader: string } | null = null;
  for (const a of appFees) {
    const d = Math.abs(a.logIndex - feeLogIndex);
    if (!best || d < best.d) best = { d, trader: a.trader };
  }
  return best?.trader ?? null;
}

/** How long an owner payout signature is accepted (10 min), so a signed admin action can't be
 *  replayed much later. Matches the platform-fee clock window. */
export const REFERRAL_OWNER_SKEW_MS = 10 * 60_000;

/** The exact text the platform owner signs to read the payout summary or mark a referrer paid.
 *  Both sides call this - never restated - and it binds the action, its argument and the time. */
export function referralOwnerMessage(action: "summary" | "mark-paid" | "publish-root" | "set-pool", at: number, arg = ""): string {
  return ["UniPad referral payouts", `action: ${action}`, `arg: ${arg.toLowerCase()}`, `at: ${at}`].join("\n");
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const isAddr = (a: unknown): a is string => typeof a === "string" && ADDR.test(a);

/**
 * May `trader` be bound to `referrer`, given whatever binding already exists? The one place the
 * bind rules live, shared by the trade credit, the bridge credit and the connect-time bind:
 *   • both must be real addresses,
 *   • no self-referral,
 *   • FIRST-TOUCH: a trader already bound keeps their first referrer, forever (even to the same
 *     one, this returns false because there is nothing to write).
 */
export function canBind(trader: unknown, referrer: unknown, existing: string | undefined | null): boolean {
  if (!isAddr(trader) || !isAddr(referrer)) return false;
  if (trader.toLowerCase() === referrer.toLowerCase()) return false; // no self-referral
  if (existing) return false; // first-touch wins - never re-bind
  return true;
}
