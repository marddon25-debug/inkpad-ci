// Shared, framework-free order model + presentation for the launchpad's advanced orders, ported
// from the UniPad terminal (paperpump lib/order-display.ts + lib/types.ts) into the launchpad's
// own (chainKey, tokenAddress) world. Kept here — not in a component — so the trade ticket, the
// orders list and the chart all agree on labels / triggers / chart lines, and so the trigger
// semantics can be unit-tested without a DOM.
//
// Order kinds and how each is executed on the launchpad (Arc-first, all LIVE / non-custodial):
//  - 'limit'    : a genuine on-chain KyberSwap Limit Order (EIP-712, funds stay in the wallet
//                 until a fill). Buy fills at/below the limit, sell at/above. lib/server/live/kyber.ts.
//  - 'stop'     : server-watched price condition → one-tap "Execute now" market order the user signs.
//                 Stop-loss sells when price ≤ trigger; breakout buys when price ≥ trigger.
//  - 'bracket'  : one exit (sell) condition with both a take-profit (≥ tpPrice) and a stop-loss
//                 (≤ slPrice), whichever is reached first.
//  - 'trailing' : sell condition that follows a ratcheting peak and fires `trail`% below it.
//  - 'dca'      : recurring one-tap — the same order size every `dca.everyMs` for `dca.rounds` rounds.
// There is NO keyless, non-custodial stop/TP-SL/trailing protocol on Arc, so those four are watched
// server-side and surface a prefilled market trade the user reviews and signs; nothing self-executes.

//  - 'move'     : server-watched % move from the value seen when armed (up or down) → one-tap trade.
// stop / limit / bracket / move conditions may compare the MARKET CAP instead of the price
// (`basis: "mcap"`); launches have a fixed 1B supply, so a market-cap line is price × 1B.
export type OrderKind = "limit" | "stop" | "bracket" | "trailing" | "move" | "dca";
export type OrderSide = "buy" | "sell";

/** Which kinds exit a position and are therefore always a sell. */
export const EXIT_ONLY_KINDS: ReadonlySet<OrderKind> = new Set<OrderKind>(["bracket", "trailing"]);

/** Recurring cadences a DCA order may use (ms per round). Mirrored by the server validator. */
export const DCA_INTERVALS = [3600000, 21600000, 86400000, 604800000] as const; // 1h, 6h, 1d, 1w
export const DCA_INTERVAL_LABEL: Record<number, string> = {
  3600000: "1 hour",
  21600000: "6 hours",
  86400000: "1 day",
  604800000: "1 week",
};

/** Expiries a conditional / limit order may carry (ms). */
export const ORDER_EXPIRIES = [3600000, 86400000, 604800000] as const; // 1h, 24h, 7d

/** The minimal order shape the display helpers read. Both the on-chain limit view and the
 *  server-watched condition record are assignable to it. Prices are in the quote asset (USD on
 *  Arc, where the quote is USDC). */
export interface DisplayOrder {
  side: OrderSide;
  kind?: OrderKind; // undefined = "limit" (keeps legacy / on-chain limit rows meaningful)
  limitPrice?: number | null; // limit / stop trigger
  trigger?: "above" | "below"; // fill direction for limit/stop; derived from side when absent
  basis?: "price" | "mcap"; // what limitPrice / tpPrice / slPrice / refValue measure (absent = price)
  movePct?: number | null; // move: signed % from refValue
  refValue?: number | null; // move: value seen when armed
  tpPrice?: number | null; // bracket take-profit (sell ≥)
  slPrice?: number | null; // bracket stop-loss (sell ≤)
  trail?: number | null; // trailing: % below the running peak
  peak?: number | null; // trailing: highest price seen since arming
  dca?: { everyMs: number; rounds: number; done: number } | null; // recurring
  status?: string;
}

/** The price direction that fills a limit/stop order: explicit `trigger`, else buy→below
 *  (buy the dip) / sell→above (take profit). */
export function orderDirection(o: Pick<DisplayOrder, "side" | "trigger">): "above" | "below" {
  return o.trigger || (o.side === "buy" ? "below" : "above");
}

/** The short noun shown on an order's badge, e.g. "Buy limit", "Stop-loss", "Trailing stop". */
export function orderKindLabel(o: Pick<DisplayOrder, "side" | "kind">): string {
  const side = o.side === "buy" ? "Buy" : "Sell";
  switch (o.kind || "limit") {
    case "stop":
      return o.side === "sell" ? "Stop-loss" : "Breakout buy";
    case "bracket":
      return "TP / SL";
    case "trailing":
      return "Trailing stop";
    case "dca":
      return side + " DCA";
    case "move":
      return side + " on move";
    default:
      return side + " limit";
  }
}

const fmtPrice = (n: number | null | undefined): string =>
  n === undefined || n === null || !Number.isFinite(n) ? "—" : "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
const fmtCap = (n: number | null | undefined): string =>
  n === undefined || n === null || !Number.isFinite(n) ? "—" : "$" + n.toLocaleString("en-US", { notation: "compact", maximumSignificantDigits: 4 });

/** A compact one-line description of an order's trigger(s), for the ticket and the orders list. */
export function orderTrigger(o: DisplayOrder): string {
  const mcap = o.basis === "mcap";
  const price = mcap ? fmtCap : fmtPrice;
  const pre = mcap ? "mcap " : "";
  switch (o.kind || "limit") {
    case "move": {
      const p = Number(o.movePct) || 0;
      return pre + (p > 0 ? "+" : "") + p + "% from " + price(o.refValue);
    }
    case "stop":
      return pre + ((o.trigger || (o.side === "sell" ? "below" : "above")) === "below" ? "when ≤ " : "when ≥ ") + price(o.limitPrice);
    case "bracket":
      return pre + "TP " + price(o.tpPrice) + " · SL " + price(o.slPrice);
    case "trailing":
      return (o.trail || 0) + "% below peak" + (o.peak ? " · peak " + fmtPrice(o.peak) : "");
    case "dca":
      return o.dca ? o.dca.done + "/" + o.dca.rounds + " rounds · every " + (DCA_INTERVAL_LABEL[o.dca.everyMs] || "?") : "recurring";
    default:
      return pre + (o.side === "buy" ? "at or below " : "at or above ") + price(o.limitPrice);
  }
}

export type OrderLineTone = "buy" | "sell" | "tp" | "sl" | "trail";
export interface OrderLine {
  price: number;
  tone: OrderLineTone;
  title: string;
}

/** The price lines a chart should draw for an OPEN order. DCA is time-based and draws none. */
export function orderChartLines(o: DisplayOrder, titlePrefix = ""): OrderLine[] {
  if (o.status && o.status !== "open") return [];
  const kind: OrderKind = o.kind || "limit";
  // Market-cap lines are drawn at the price they imply (fixed 1B supply on every launch).
  const k = o.basis === "mcap" ? 1 / 1_000_000_000 : 1;
  if (k !== 1) o = { ...o, limitPrice: o.limitPrice != null ? o.limitPrice * k : o.limitPrice, tpPrice: o.tpPrice != null ? o.tpPrice * k : o.tpPrice, slPrice: o.slPrice != null ? o.slPrice * k : o.slPrice, refValue: o.refValue != null ? o.refValue * k : o.refValue };
  if (kind === "move") {
    const t = Number(o.refValue) > 0 && Number(o.movePct) ? o.refValue! * (1 + o.movePct! / 100) : 0;
    return t > 0 ? [{ price: t, tone: o.side === "buy" ? "buy" : "sell", title: titlePrefix + "Move " + (o.movePct! > 0 ? "+" : "") + o.movePct + "%" }] : [];
  }
  if (kind === "bracket") {
    const out: OrderLine[] = [];
    if (Number(o.tpPrice) > 0) out.push({ price: o.tpPrice!, tone: "tp", title: titlePrefix + "Take-profit" });
    if (Number(o.slPrice) > 0) out.push({ price: o.slPrice!, tone: "sl", title: titlePrefix + "Stop-loss" });
    return out;
  }
  if (kind === "trailing") {
    const stop = Number(o.peak) > 0 && Number(o.trail) > 0 ? o.peak! * (1 - o.trail! / 100) : 0;
    return stop > 0 ? [{ price: stop, tone: "trail", title: titlePrefix + "Trailing stop" }] : [];
  }
  if (kind === "dca") return [];
  if (!(Number(o.limitPrice) > 0)) return [];
  const title = kind === "stop" ? (o.side === "sell" ? "Stop-loss" : "Breakout") : (o.side === "buy" ? "Buy" : "Sell") + " limit";
  return [{ price: o.limitPrice!, tone: o.side === "buy" ? "buy" : "sell", title: titlePrefix + title }];
}

// ---- on-chain limit-order view (shared by the server builder/reader and the browser) ----
export type LimitStatus = "open" | "partially_filled" | "cancelling" | "filled" | "cancelled" | "expired" | "unknown";
export const isOpenStatus = (s: LimitStatus): boolean => s === "open" || s === "partially_filled" || s === "cancelling";
export const LIMIT_STATUS_LABEL: Record<LimitStatus, string> = {
  open: "Open",
  partially_filled: "Partially filled",
  cancelling: "Cancelling",
  filled: "Filled",
  cancelled: "Cancelled",
  expired: "Expired",
  unknown: "Unknown",
};

export interface LimitFill {
  txHash: string;
  at: number | null;
  tokenAmount: number;
  quoteAmount: number;
  usd: number | null;
  explorer: string;
}

/** One LIVE KyberSwap limit order as a display row. Amounts are decimal units; `limitPrice` is
 *  quote-asset units per whole token, `limitPriceUsd` the same in USD when known. */
export interface LiveLimitView {
  chain: string; // launchpad chain key (e.g. "arc-mainnet")
  id: string; // Kyber order id
  side: OrderSide;
  token: string; // traded token address
  symbol: string;
  quote: { address: string; symbol: string; usd: number | null };
  limitPrice: number | null;
  limitPriceUsd: number | null;
  tokenAmount: number;
  quoteAmount: number;
  filledTokenAmount: number;
  filledQuoteAmount: number;
  filledPct: number;
  status: LimitStatus;
  open: boolean;
  createdAt: number | null;
  expiresAt: number | null;
  contract?: string;
  cancel: ("gasless" | "onchain")[];
  fills: LimitFill[];
  venue: string;
}
