// A wallet's position in one token, from its own trades: average cost, fees included. Pure (no
// I/O, no aliases), so scripts/pnl.test.mjs imports it directly.
//
// AVERAGE COST, NOT FIFO. A buy adds its tokens and what it cost (the quote paid plus the fee).
// A sell takes the AVERAGE cost of the tokens it sold off the basis, proportionally, and books
// proceeds (the quote received minus the fee) minus that cost as realised P&L.
//
// WHAT THIS CANNOT KNOW, AND SAYS SO. Tokens that arrived by transfer, or were bought before the
// trade index starts, have no cost basis here:
//   - a sell of more than the tape ever saw bought: the excess is `soldUnknownQty` and books NO
//     realised P&L (inventing a $0 cost would report the whole sale as profit);
//   - a held balance above what the tape bought: the excess is `unknownQty` in valuePosition and
//     books NO unrealised P&L. Its value is still counted - it is in the wallet.
// Both set `partial`, and the UI prints "-" with the reason, never $0.

export interface PnlTrade {
  /** unix seconds */
  time: number;
  side: "buy" | "sell";
  /** tokens bought or sold (whole tokens) */
  tokens: number;
  /** quote paid (buy) or received (sell) AT THE POOL, before our fee */
  quote: number;
  /** the fee this trade paid, in quote units, when the venue reports it */
  feeQuote?: number;
}

export interface Position {
  /** tokens with a known cost basis still held, per the tape */
  qty: number;
  /** what `qty` cost, fees included (quote units) */
  costQuote: number;
  /** cost per token of what is held, or null when nothing with a basis is held */
  avgEntryQuote: number | null;
  /** realised P&L on sells whose tokens had a basis (quote units) */
  realizedQuote: number;
  /** tokens sold that the tape never saw bought (transfers in / before the index) */
  soldUnknownQty: number;
  boughtQuote: number;
  soldQuote: number;
  feesQuote: number;
  firstBuyAt: number | null;
  lastAt: number;
  partial: boolean;
}

const fin = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/** Walk the trades oldest-first. `feeBps` estimates the fee when a trade does not report one. */
export function positionFromTrades(trades: readonly PnlTrade[], feeBps = 0): Position {
  const sorted = [...trades].sort((a, b) => fin(a.time) - fin(b.time));
  let qty = 0, cost = 0, realized = 0, soldUnknown = 0, bought = 0, sold = 0, fees = 0, last = 0;
  let firstBuy: number | null = null;
  const bps = Math.max(0, fin(feeBps));
  for (const t of sorted) {
    const tokens = fin(t.tokens), quote = fin(t.quote);
    if (!(tokens > 0) || quote < 0) continue;
    const fee = t.feeQuote !== undefined && Number.isFinite(t.feeQuote) && t.feeQuote >= 0 ? t.feeQuote : (quote * bps) / 10_000;
    fees += fee;
    last = Math.max(last, fin(t.time));
    if (t.side === "buy") {
      qty += tokens;
      cost += quote + fee;
      bought += quote;
      if (firstBuy === null) firstBuy = fin(t.time);
      continue;
    }
    sold += quote;
    const matched = Math.min(tokens, qty);
    if (matched < tokens) soldUnknown += tokens - matched;
    if (matched > 0) {
      const proceeds = (quote - fee) * (matched / tokens);
      const basis = (cost * matched) / qty;
      realized += proceeds - basis;
      qty -= matched;
      cost -= basis;
      if (qty < 1e-12) { qty = 0; cost = 0; } // float dust after a full exit
    }
  }
  return {
    qty, costQuote: cost, avgEntryQuote: qty > 0 ? cost / qty : null, realizedQuote: realized,
    soldUnknownQty: soldUnknown, boughtQuote: bought, soldQuote: sold, feesQuote: fees,
    firstBuyAt: firstBuy, lastAt: last, partial: soldUnknown > 0,
  };
}

export interface Valued {
  /** tokens held (the wallet balance when read, else what the tape says) */
  heldQty: number;
  /** held tokens with no cost basis (transfers in / before the index) */
  unknownQty: number;
  /** null when the price is unread */
  valueQuote: number | null;
  /** cost of the held tokens that have a basis */
  costQuote: number;
  /** null when the price is unread or nothing held has a basis */
  unrealizedQuote: number | null;
  /** unrealised ÷ cost, percent; null when unknown */
  unrealizedPct: number | null;
  partial: boolean;
}

/**
 * Value a position at a price. `heldQty` = the wallet's actual balance when it was read (null =
 * not read: trust the tape). A balance BELOW the tape's means tokens left by transfer: the basis
 * shrinks with them. ABOVE means tokens arrived with no basis: valued, never given a P&L.
 */
export function valuePosition(p: Position, priceQuote: number | null, heldQty: number | null = null): Valued {
  const held = heldQty !== null && Number.isFinite(heldQty) && heldQty >= 0 ? heldQty : p.qty;
  const known = Math.min(held, p.qty);
  const cost = p.qty > 0 ? (p.costQuote * known) / p.qty : 0;
  const unknown = Math.max(0, held - p.qty);
  const priced = priceQuote !== null && Number.isFinite(priceQuote) && priceQuote > 0;
  const unreal = priced && known > 0 ? known * priceQuote! - cost : null;
  return {
    heldQty: held,
    unknownQty: unknown,
    valueQuote: priced ? held * priceQuote! : null,
    costQuote: cost,
    unrealizedQuote: unreal,
    unrealizedPct: unreal !== null && cost > 0 ? (unreal / cost) * 100 : null,
    partial: p.partial || unknown > 1e-12,
  };
}

export interface PnlRow { quoteUsd: number | null; pos: Position; val: Valued }
export interface PnlTotals {
  /** sums in USD over the rows whose USD rate read; null when none did */
  valueUsd: number | null;
  costUsd: number | null;
  unrealizedUsd: number | null;
  unrealizedPct: number | null;
  realizedUsd: number | null;
  /** rows left out of the USD sums (rate unread) or with an unknown part */
  unpricedRows: number;
  partialRows: number;
  open: number;
}

/** Portfolio totals. A row whose USD rate did not read is left OUT of the sums and counted, so a
 *  total is never a mix of dollars and an anchor constant. */
export function pnlTotals(rows: readonly PnlRow[]): PnlTotals {
  let value = 0, cost = 0, unreal = 0, realized = 0, priced = 0, unpriced = 0, partial = 0, open = 0, hasUnreal = false, hasValue = false, valueGap = false;
  for (const r of rows) {
    if (r.val.heldQty > 0) open++;
    if (r.val.partial) partial++;
    if (!(r.quoteUsd && r.quoteUsd > 0)) { unpriced++; continue; }
    priced++;
    realized += r.pos.realizedQuote * r.quoteUsd;
    if (r.val.valueQuote !== null) { value += r.val.valueQuote * r.quoteUsd; hasValue = true; }
    // held but the token price did not read: left out of Value, so counted (a lone one used to show "$0")
    else if (r.val.heldQty > 0) { unpriced++; valueGap = true; }
    if (r.val.unrealizedQuote !== null) { unreal += r.val.unrealizedQuote * r.quoteUsd; cost += r.val.costQuote * r.quoteUsd; hasUnreal = true; }
  }
  return {
    valueUsd: hasValue ? value : priced && !valueGap ? 0 : null,
    costUsd: hasUnreal ? cost : null,
    unrealizedUsd: hasUnreal ? unreal : null,
    unrealizedPct: hasUnreal && cost > 0 ? (unreal / cost) * 100 : null,
    realizedUsd: priced ? realized : null,
    unpricedRows: unpriced,
    partialRows: partial,
    open,
  };
}
