// The connected wallet's position in the token of the page it is on (owner 2026-12-14: "when connecting wallet, it needs
// to show us pnl for that token if am a holder of it, needs to happen for everyone"). From the wallet's LANDED trades
// only (the stored tape: receipt-backed rows, never a "sent" swap) and its balance now. Average-cost basis, the same
// book as the bundle desk's Holder book (lib/starknet/holderPnl.ts pnlBooks): a buy adds its tokens at what it paid in
// USD at the time; a sell realizes what it received minus the average cost of what it sold.
// Tokens the wallet holds beyond what these trades bought (a transfer in, an airdrop, an allocation, a buy older than the
// stored history) have NO cost: they count in the balance and its value, never in the P&L. Unknown is null (shown "-"),
// never 0 and never guessed. Pure (scripts/sn-my-position.test.mjs).
import { pnlBooks } from "./holderPnl";

export interface PositionTrade { time: number; side: "buy" | "sell"; tokenAmount: number; valueUsd: number | null }

export interface MyPosition {
  /** whole tokens held now; null = unread */
  balance: number | null;
  /** balance x price now */
  valueUsd: number | null;
  /** average USD paid per token still held from these buys */
  avgCostUsd: number | null;
  /** what the held, bought tokens cost */
  costUsd: number | null;
  unrealizedUsd: number | null;
  unrealizedPct: number | null;
  realizedUsd: number | null;
  /** realized + unrealized, over everything bought here */
  totalUsd: number | null;
  totalPct: number | null;
  investedUsd: number | null;
  /** held tokens with no known cost (received, airdropped, or bought before the stored history) */
  noCostTokens: number;
  buys: number;
  sells: number;
}

const EPS = 1e-9;
const fin = (x: number | null): number | null => (x !== null && Number.isFinite(x) ? x : null);

/** The wallet's position from its own trades (any order), its balance now (whole tokens, null = unread) and the price. */
export function myPosition(trades: readonly PositionTrade[], balance: number | null, priceUsd: number): MyPosition {
  const px = priceUsd > 0 && Number.isFinite(priceUsd) ? priceUsd : 0;
  const bal = balance !== null && Number.isFinite(balance) ? Math.max(0, balance) : null;
  const book = pnlBooks(trades.map((t) => ({ time: t.time, side: t.side, tokenAmount: t.tokenAmount, valueUsd: t.valueUsd ?? 0, trader: "me" })), (a) => a).get("me");
  const buys = trades.filter((t) => t.side === "buy" && t.tokenAmount > 0).length;
  const sells = trades.filter((t) => t.side === "sell" && t.tokenAmount > 0).length;
  const valueUsd = bal !== null && px > 0 ? bal * px : null;
  if (!book) {
    return { balance: bal, valueUsd, avgCostUsd: null, costUsd: null, unrealizedUsd: null, unrealizedPct: null, realizedUsd: null, totalUsd: null, totalPct: null, investedUsd: null, noCostTokens: bal ?? 0, buys, sells };
  }
  const known = !book.unknownValue;
  // the part of the balance these buys account for (a balance below it: some left by transfer, their cost goes with them)
  const heldKnown = bal === null ? null : Math.min(bal, book.basisTokens);
  const avgCostUsd = known && book.basisTokens > EPS ? book.basisUsd / book.basisTokens : null;
  const costUsd = avgCostUsd !== null && heldKnown !== null && heldKnown > EPS ? avgCostUsd * heldKnown : null;
  const unrealizedUsd = costUsd !== null && px > 0 ? heldKnown! * px - costUsd : null;
  const unrealizedPct = unrealizedUsd !== null && costUsd! > 0 ? (unrealizedUsd / costUsd!) * 100 : null;
  const realizedUsd = known && !book.uncoveredSell ? book.realizedUsd : null;
  const investedUsd = known ? trades.reduce((s, t) => (t.side === "buy" && t.tokenAmount > 0 ? s + (t.valueUsd ?? 0) : s), 0) : null;
  const closed = heldKnown !== null && heldKnown <= EPS;
  const totalUsd = realizedUsd !== null && (unrealizedUsd !== null || closed) && buys > 0 ? realizedUsd + (unrealizedUsd ?? 0) : null;
  const totalPct = totalUsd !== null && investedUsd !== null && investedUsd > 0 ? (totalUsd / investedUsd) * 100 : null;
  return {
    balance: bal, valueUsd: fin(valueUsd), avgCostUsd: fin(avgCostUsd), costUsd: fin(costUsd), unrealizedUsd: fin(unrealizedUsd), unrealizedPct: fin(unrealizedPct),
    realizedUsd: fin(realizedUsd), totalUsd: fin(totalUsd), totalPct: fin(totalPct), investedUsd: fin(investedUsd),
    noCostTokens: bal === null ? 0 : Math.max(0, bal - (heldKnown ?? 0)), buys, sells,
  };
}

/** Whether the row shows: the wallet holds the token, or traded it (a full exit still shows its realized P&L). */
export const showPosition = (p: MyPosition): boolean => (p.balance ?? 0) > EPS || p.buys + p.sells > 0;
