// Big-buy notifications (owner 2026-12-07: "for buys over 500 usd, it needs to be shown as notifications, but once at a
// time.. and only about starkpad tokens"). Which landed trades ring: a transaction's legs (one fill per pool on a split
// route) are merged FIRST (lib/tapeLegs.ts), then the threshold applies to the whole buy, so $300 + $250 through two
// pools is one $550 buy and two $600 fills are never two toasts. Pending trades never ring; unknown USD never counts;
// only recent ones (a first read's history is not news). Whether the token is ours is the caller's (the indexer: $STARKPAD
// and STARKPad pad launches, curve launches included). Pure: scripts/sn-big-buys.test.mjs.
import { mergeTxLegs, type TapeLeg } from "@/lib/tapeLegs";

export const BIG_BUY_USD = 500;
/** a buy older than this (unix s) when first read is history, not a notification */
export const BIG_BUY_MAX_AGE_S = 180;

export interface BigBuyHit { valueUsd: number; trader: string; txHash: string; time: number }

/** The big buys among a read's trades (any order), newest last. */
export function bigBuysOf(trades: readonly (TapeLeg & { pending?: boolean })[], nowSec: number, threshold = BIG_BUY_USD, maxAgeS = BIG_BUY_MAX_AGE_S): BigBuyHit[] {
  const landed = trades.filter((t) => !t.pending);
  const out: BigBuyHit[] = [];
  for (const t of mergeTxLegs(landed)) {
    if (t.side !== "buy" || !Number.isFinite(t.valueUsd) || t.valueUsd < threshold) continue;
    if (!(t.time > 0) || nowSec - t.time > maxAgeS || !t.txHash) continue;
    out.push({ valueUsd: t.valueUsd, trader: String(t.trader), txHash: t.txHash, time: t.time });
  }
  return out.sort((a, b) => a.time - b.time);
}
