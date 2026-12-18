// STARKPad stocks fast lane (design S v2, launchpad/docs/STOCKS_DESIGN_S_SPEC.md), the rules both the browser and the
// server use: launch parameters (§5.2), the quote arithmetic (§6.2), the browser's own check of a quote (§6.5), the
// price band (§6.3), the session rule (§6.4), the timeline estimates (§11.1) and the order view the page draws.
// Pure: no fetch, no env except the build flag below, no server imports. Contract shapes: ./stockFastAbi.ts only.
// Ships OFF: NEXT_PUBLIC_STARKNET_STOCKS_FAST=1 AND a filled ./stockFast.json AND a deployed route B are all needed.
import { getAddress, type Address } from "viem";
import { FELT_BOUND, MAX_FEE_BPS, type RouteBConfig } from "./stockRouteB";
import { usMarketOpen } from "./stockRouteBSafety";
import { SIDE_BUY, SIDE_SELL, TAG_MASK, orderId, type FastOrder } from "./stockFastAbi";

export type FastSide = "buy" | "sell";
const USD = 1_000_000n; // one dollar in USDC / USDG raw units (6 dp)

/** Launch values for stage `holders` (spec §5.2). One object; nothing else in the lane carries a second copy. */
export const FAST = {
  floatTarget6: 1_500n * USD,
  orderCap6: 500n * USD, minOrder6: 5n * USD,
  buysInFlight: 4, buysPerTicker: 2, sellsUnreleasedPerTicker: 1, sellsUnreleased: 3,
  hourlyCap6: 5_000n * USD, dailyCap6: 25_000n * USD, fillsPerHour: 60, fillsPerDay: 500,
  lossLimit6: 20n * USD,
  slippage: { def: 30, min: 10, max: 100 },
  /** Buy: start only with this much time left; stop trying to fill below `buyStopS` (then unwind). Sell: fill only with `sellMinS` left. */
  buyStartS: 60, buyStopS: 6, sellMinS: 10,
  /** Buys act on pre-confirmed state up to this; above it the open must be accepted on L2. Sells release after acceptance, plus `finalBlocks` above it. */
  preconfirmedMax6: 100n * USD, finalBlocks: 6,
  ttlS: { buy: 120, sell: 75 }, quoteValidS: 30,
  kyberFloorBps: 20, routeMaxAgeMs: 2_000, refMaxAgeMs: { buy: 15_000, sell: 5_000 },
  declinesPerHour: 30,
  solverCost: { buy: { fixed6: 250_000n, bps: 13 }, sell: { fixed6: 100_000n, bps: 9 } },
  /** The browser refuses a quote whose solver cost is above this ($0.30 + 15 bps of the amount). */
  solverCostCap: { fixed6: 300_000n, bps: 15 },
  floatBuffer6: 20n * USD,
  /** No fast quotes this close to the session's close (spec §6.4). */
  closeWindowS: { buy: 300, sell: 600 },
  band: { agreeBps: 50, buyBps: 150, sellAboveBps: 50, sellBelowBps: 150 },
  browserTolBps: 10, deadlineSlackS: 10, minTtlS: 20,
  /** server clock minus the latest Starknet block's timestamp must be inside this, else no quote. */
  clock: { behindS: 5, aheadS: 15 }, skewS: 5,
  /** The solver's own sale of a paid-for sell: its on-chain USDG floor sits this far under the price it paid at. */
  settleFloorBps: 150, settleTtlS: 1_800, heldAlarmS: 120,
  quotes: { perMinute: 6, perHour: 60, perIpMinute: 20, declinesPerHour: 3, declinedBlockS: 3_600, open: 2 },
  leaderTtlMs: 10_000, leaderRenewMs: 3_000, pollMs: 300, beatStaleMs: 10_000, watchStaleMs: 60_000,
} as const;

// ───────────────────────────── flags and the pinned map ─────────────────────────────

export interface FastConfig {
  desk: Address; relay: Address; solverSn: string; solverRh: Address; sellLane: number; sellImpl: Address;
  /** ticker -> the escrow instance that lists its S- token (a new ticker batch is a new instance, spec §3.1a). */
  tickers: Record<string, { escrow: string }>;
  /** Instant mode: the stark key quotes must verify against (instant_config().quote_key). null = instant mode off. */
  quoteKey: string | null;
}
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const isFelt = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a) && BigInt(a) > 0n && BigInt(a) < FELT_BOUND;
/** The pinned file, or what it still lacks (every address null = not deployed: the lane stays off). */
export function parseFastConfig(j: unknown): { config: FastConfig } | { missing: string[] } {
  const c = (j ?? {}) as Record<string, unknown>, missing: string[] = [];
  for (const k of ["desk", "relay", "solverRh", "sellImpl"]) if (!isAddr(c[k])) missing.push(k);
  if (!isFelt(c.solverSn)) missing.push("solverSn");
  if (!Number.isInteger(c.sellLane) || (c.sellLane as number) < 1 || (c.sellLane as number) > 255) missing.push("sellLane (a route B lane id above 0)");
  const tickers: Record<string, { escrow: string }> = {};
  const t = c.tickers && typeof c.tickers === "object" && !Array.isArray(c.tickers) ? (c.tickers as Record<string, Record<string, unknown>>) : {};
  for (const [k, v] of Object.entries(t)) {
    if (!/^[A-Z0-9.]{1,10}$/.test(k) || !isFelt(v?.escrow)) { missing.push(`tickers.${k}`); continue; }
    tickers[k] = { escrow: "0x" + BigInt(v.escrow as string).toString(16) };
  }
  if (!Object.keys(tickers).length) missing.push("tickers");
  if (missing.length) return { missing };
  // optional: a malformed key is treated as absent (instant mode off), never as a reason to switch the order path off
  const quoteKey = isFelt(c.quoteKey) ? "0x" + BigInt(c.quoteKey as string).toString(16) : null;
  return { config: { desk: getAddress(c.desk as string), relay: getAddress(c.relay as string), solverSn: "0x" + BigInt(c.solverSn as string).toString(16), solverRh: getAddress(c.solverRh as string), sellLane: c.sellLane as number, sellImpl: getAddress(c.sellImpl as string), tickers, quoteKey } };
}
/** The build-time half of the switch: the flag is "1" and the pinned file is filled. (The server also needs STARKNET_STOCK_FAST=1.) */
export function fastBuildGate(flag: string | undefined, json: unknown): { on: true; config: FastConfig } | { on: false; why: string[] } {
  if ((flag ?? "").trim() !== "1") return { on: false, why: ["flag"] };
  const r = parseFastConfig(json);
  return "missing" in r ? { on: false, why: r.missing } : { on: true, config: r.config };
}
export interface FastStock { ticker: string; symbol: string; escrow: string; sToken: string; stock: Address; router: Address; decimals: number }
/** One ticker of the fast lane: its escrow from the fast file, its tokens from route B's own pinned file (one source). */
export function fastStock(f: FastConfig, b: Pick<RouteBConfig, "stocks">, ticker: string): FastStock | null {
  const e = f.tickers[ticker], s = b.stocks[ticker];
  if (!e || !s || s.closed || s.decimals !== 18) return null;
  return { ticker, symbol: s.symbol, escrow: e.escrow, sToken: "0x" + BigInt(s.sToken).toString(16), stock: s.token, router: s.router, decimals: s.decimals };
}

// ───────────────────────────── quote arithmetic (spec §6.2) ─────────────────────────────

const bps = (v: bigint, b: number) => (v * BigInt(b)) / 10_000n;
/** The platform fee exactly as the escrow computes it: floor(notional * bps / 10_000). */
export const feeOf = (notional6: bigint, feeBps: number) => bps(notional6, feeBps);
export const solverCost = (side: FastSide, amount6: bigint) => FAST.solverCost[side].fixed6 + bps(amount6, FAST.solverCost[side].bps);
export const solverCostCap = (amount6: bigint) => FAST.solverCostCap.fixed6 + bps(amount6, FAST.solverCostCap.bps);
export const slippageOk = (s: unknown): s is number => Number.isInteger(s) && (s as number) >= FAST.slippage.min && (s as number) <= FAST.slippage.max;

/** Buy: what the solver spends on Robinhood Chain for `amount6` USDC in (everything bought goes to the user). */
export function buySpend(amount6: bigint, feeBps: number): { fee6: bigint; cost6: bigint; spend6: bigint } {
  const fee6 = feeOf(amount6, feeBps), cost6 = solverCost("buy", amount6);
  return { fee6, cost6, spend6: amount6 - fee6 - cost6 };
}
/** Buy: the signed floor from the route's output for `spend6`, less the tag rounding (under 2^40 raw units). */
export function buyMinOut(kyberOut: bigint, slippageBps: number): bigint {
  const exp = kyberOut > TAG_MASK ? kyberOut - TAG_MASK : 0n;
  return exp - bps(exp, slippageBps);
}
/** Sell: gross = route output - solver cost; the fee is the escrow's (on gross); min_out is net of it and of slippage. */
export function sellAmounts(kyberOut6: bigint, feeBps: number, slippageBps: number): { cost6: bigint; gross6: bigint; fee6: bigint; net6: bigint; minOut6: bigint } {
  const cost6 = solverCost("sell", kyberOut6), gross6 = kyberOut6 > cost6 ? kyberOut6 - cost6 : 0n;
  const fee6 = feeOf(gross6, feeBps), net6 = gross6 - fee6;
  return { cost6, gross6, fee6, net6, minOut6: net6 - bps(net6, slippageBps) };
}
/** The floor on the LOCKED amount the solver passes to buyAndLock (spec §5.3, U4). */
export function minStock(minOut: bigint, freshOut: bigint): bigint {
  const f = bps(freshOut, 10_000 - FAST.kyberFloorBps) - (TAG_MASK + 1n);
  return f > minOut ? f : minOut;
}
/** What a sell fill pays: the quoted gross, or what the fresh route supports when that still nets the minimum; null = decline. */
export function sellGross(p: { quotedGross6: bigint; freshOut6: bigint; minOut6: bigint; feeBps: number }): bigint | null {
  const fresh = sellAmounts(p.freshOut6, p.feeBps, 0).gross6;
  const pay = fresh < p.quotedGross6 ? fresh : p.quotedGross6; // never more than quoted
  return pay > 0n && pay - feeOf(pay, p.feeBps) >= p.minOut6 ? pay : null;
}

// ───────────────────────────── price band (spec §6.3) ─────────────────────────────

export interface RefPrice { usd: number; at: number; sources: number; spreadBps: number }
export type BandProblem = "reference_unavailable" | "reference_stale" | "sources_disagree" | "price_out_of_band";
/** The route's own price (USDG per whole token) against the reference of one whole token. null = inside the rule. */
export function bandProblem(p: { side: FastSide; usdg6: bigint; tokens: bigint; decimals: number; ref: RefPrice | null; now: number }): BandProblem | null {
  const r = p.ref;
  if (!r || !(r.usd > 0) || !Number.isFinite(r.usd) || p.usdg6 <= 0n || p.tokens <= 0n) return "reference_unavailable";
  if (p.now - r.at > FAST.refMaxAgeMs[p.side] || r.at > p.now + 2_000) return "reference_stale";
  if (r.sources < 2 || !(r.spreadBps <= FAST.band.agreeBps)) return "sources_disagree";
  const exec = Number((p.usdg6 * 10n ** BigInt(p.decimals)) / p.tokens) / 1e6;
  const diff = (exec / r.usd - 1) * 10_000;
  if (!Number.isFinite(diff)) return "price_out_of_band";
  const hi = p.side === "buy" ? FAST.band.buyBps : FAST.band.sellAboveBps, lo = p.side === "buy" ? FAST.band.buyBps : FAST.band.sellBelowBps;
  return diff > hi || diff < -lo ? "price_out_of_band" : null;
}

// ───────────────────────────── session rule (spec §6.4) ─────────────────────────────

/** Regular US session only (route B's calendar, early closes included), and not inside the side's close window. */
export function sessionProblem(side: FastSide, nowMs: number): "market_closed" | "near_close" | null {
  if (!usMarketOpen(nowMs)) return "market_closed";
  return usMarketOpen(nowMs + FAST.closeWindowS[side] * 1000) ? null : "near_close";
}

// ───────────────────────────── the quote on the wire, and the browser's own check (spec §6.5) ─────────────────────────────

/** What the quote endpoint answers for the fast lane. Every amount is a decimal string of raw units. The order has NO
 *  nonce: the page picks it when the user presses the button and never sends it before the transaction. */
export interface FastQuote {
  quoteId: string; side: FastSide; ticker: string; escrow: string; usdc: string;
  order: { user: string; solver: string; token: string; amountIn: string; minOut: string; maxFeeBps: number; deadline: number };
  /** expected out (raw), the fee and the solver cost in USDC raw, the slippage the minimum was built with. */
  expected: string; fee6: string; solverCost6: string; slippageBps: number; gross6?: string;
  refUsd: number | null; issuedAt: number; expiresAt: number;
}
/** 248 random bits, never zero (spec §3.6a: the page's nonce is what makes a lock impossible before the order exists). */
export function randomNonce(rand: (b: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const b = rand(new Uint8Array(31));
  b[30] |= 1;
  return "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
export function orderOf(q: FastQuote, nonce: string): FastOrder {
  return { side: q.side === "buy" ? SIDE_BUY : SIDE_SELL, user: q.order.user, solver: q.order.solver, token: q.order.token, amountIn: BigInt(q.order.amountIn), minOut: BigInt(q.order.minOut), maxFeeBps: q.order.maxFeeBps, deadline: BigInt(q.order.deadline), nonce, quoteId: q.quoteId };
}
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
/** The page's check before the wallet opens. `mine`: what THIS browser knows (pinned constants, the user's own input,
 *  its own Kyber figure). Any line returned = nothing is signed. */
export function quoteProblems(q: FastQuote, mine: {
  side: FastSide; stock: FastStock; solverSn: string; usdc: string; user: string; amountIn: bigint; slippageBps: number;
  /** the fee the page showed for this user (read by the page from the escrow) */ feeBps: number;
  /** this browser's own Kyber output for the same trade: stock raw for a buy (of the solver's spend), USDG raw for a sell */ ownKyberOut: bigint | null;
  nowS: number;
}): string[] {
  const out: string[] = [];
  const o = q.order;
  if (q.side !== mine.side || q.ticker !== mine.stock.ticker) out.push("The quote is for a different trade.");
  if (!same(q.escrow, mine.stock.escrow)) out.push("The quote names a contract that isn't STARKPad's escrow for this stock.");
  if (!same(o.solver, mine.solverSn)) out.push("The quote names a solver that isn't STARKPad's.");
  if (!same(q.usdc, mine.usdc)) out.push("The quote names a dollar token that isn't Starknet USDC.");
  if (!same(o.token, mine.stock.sToken)) out.push("The quote names a different stock token.");
  if (!same(o.user, mine.user)) out.push("The quote is for a different wallet.");
  let amountIn = -1n, minOut = -1n, cost = -1n;
  try { amountIn = BigInt(o.amountIn); minOut = BigInt(o.minOut); cost = BigInt(q.solverCost6); } catch { /* refused below */ }
  if (amountIn !== mine.amountIn) out.push("The quote's amount isn't the amount you entered.");
  if (minOut <= 0n) out.push("The quote has no minimum.");
  if (!slippageOk(mine.slippageBps) || q.slippageBps !== mine.slippageBps) out.push("The quote's slippage isn't the one you chose.");
  if (!Number.isInteger(o.maxFeeBps) || o.maxFeeBps < 0 || o.maxFeeBps > MAX_FEE_BPS || o.maxFeeBps !== mine.feeBps) out.push("The quote's STARKPad fee isn't the fee shown.");
  const left = o.deadline - mine.nowS;
  if (!(left >= FAST.minTtlS && left <= FAST.ttlS[mine.side] + FAST.deadlineSlackS)) out.push("The quote's deadline is outside what STARKPad allows.");
  const notional = mine.side === "buy" ? amountIn : (() => { try { return BigInt(q.gross6 ?? "0") + cost; } catch { return 0n; } })();
  if (cost < 0n || cost > solverCostCap(notional)) out.push("The quote's network cost is above STARKPad's limit.");
  if (mine.ownKyberOut === null || mine.ownKyberOut <= 0n) out.push("This browser couldn't price the trade itself, so the quote can't be checked.");
  else {
    const own = mine.side === "buy" ? buyMinOut(mine.ownKyberOut, mine.slippageBps) : sellAmounts(mine.ownKyberOut, mine.feeBps, mine.slippageBps).minOut6;
    if (minOut < own - bps(own, FAST.browserTolBps)) out.push("The quote's minimum is lower than this browser's own price check allows.");
  }
  if (mine.side === "buy") {
    const s = buySpend(amountIn, mine.feeBps);
    try { if (BigInt(q.fee6) !== s.fee6) out.push("The quote's fee amount doesn't match its rate."); } catch { out.push("The quote's fee amount is unreadable."); }
  }
  return out;
}
/** The order id the page computes locally for the order it is about to sign. */
export const localOrderId = (q: FastQuote, nonce: string) => orderId(q.escrow, orderOf(q, nonce));

/** Canonical JSON for the quote HMAC (spec §6.2): keys in lexicographic order, no whitespace, every number and bigint
 *  a decimal string, strings as given (addresses are normalised by the caller). */
export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "bigint" || typeof v === "number") return JSON.stringify(String(v));
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

// ───────────────────────────── timeline (spec §11.1) ─────────────────────────────

/** The measured legs the estimates are sums of, in seconds. The page's words come from these, never from prose. */
export const LEG_S = { sign: 1.2, solverSees: 0.7, waitAccepted: 2.8, rhIncluded: 0.35, validators: 5, validatorsTail: 9, fill: 1.6, landed: 3, sellFill: 1.2 } as const;
export interface FastEta { deliveredS: number; landedS: number; tailS: number }
export function fastEta(side: FastSide, amount6: bigint): FastEta {
  if (side === "sell") { const d = LEG_S.sign + LEG_S.solverSees + LEG_S.sellFill; return { deliveredS: d, landedS: d + LEG_S.landed, tailS: d + LEG_S.landed + LEG_S.sellFill }; }
  const d = LEG_S.sign + LEG_S.solverSees + (amount6 > FAST.preconfirmedMax6 ? LEG_S.waitAccepted : 0) + LEG_S.rhIncluded + LEG_S.validators + LEG_S.fill;
  return { deliveredS: d, landedS: d + LEG_S.landed, tailS: d + LEG_S.landed + (LEG_S.validatorsTail - LEG_S.validators) };
}
/** "about 12 seconds": the landed figure (the page shows a trade only when it has landed), always with "about". */
export const etaText = (e: FastEta) => `about ${Math.round(e.landedS)} seconds`;
/** Longest a user's funds can be out without a trade: the order's time to live plus one refund transaction. */
export const refundWithinS = (side: FastSide) => FAST.ttlS[side] + FAST.deadlineSlackS + 5;

// ───────────────────────────── the order as the page sees it ─────────────────────────────

/** Public steps. "delivered" only with the fill's success receipt accepted on L2; "refunded" only with the refund's. */
export type FastStep = "opened" | "buying" | "proving" | "paying" | "delivered" | "refunding" | "refunded" | "unknown";
export interface FastOrderView {
  id: string; side: FastSide; ticker: string; step: FastStep; final: boolean;
  /** true only when the fill's success receipt is accepted on L2: the ONLY case a trade row or balance change may show. */
  showRow: boolean;
  refund: "none" | "pending" | "done";
  /** unix s after which anyone (this page too) may send the escrow's refund. */
  deadline: number; openTx: string | null; fillTx: string | null; refundTx: string | null;
  amountIn: string; minOut: string; received: string | null; note: string | null; at: number;
}
export const FAST_PATH: Record<FastSide, readonly FastStep[]> = { buy: ["opened", "buying", "proving", "delivered"], sell: ["opened", "paying", "delivered"] };
export const STEP_LABEL: Record<FastStep, string> = {
  opened: "Order placed", buying: "Buying on Robinhood Chain", proving: "Proof on its way", paying: "Paying you", delivered: "Delivered",
  refunding: "Refund on its way", refunded: "Refunded", unknown: "-",
};
export const stepLabel = (s: FastStep, side: FastSide) => (s === "delivered" && side === "sell" ? "Paid" : STEP_LABEL[s] ?? "-");
export interface TimelineRow { step: FastStep; label: string; status: "done" | "now" | "todo" }
/** The happy path with where the order is; a refund replaces the unreached steps with its own two. */
export function fastTimeline(v: Pick<FastOrderView, "side" | "step" | "refund">): TimelineRow[] {
  const path = FAST_PATH[v.side];
  if (v.refund !== "none" || v.step === "refunding" || v.step === "refunded") {
    const done = v.refund === "done" || v.step === "refunded";
    return [{ step: "opened", label: stepLabel("opened", v.side), status: "done" }, { step: "refunding", label: stepLabel("refunding", v.side), status: done ? "done" : "now" }, { step: "refunded", label: stepLabel("refunded", v.side), status: done ? "done" : "todo" }];
  }
  const at = path.indexOf(v.step);
  return path.map((s, i) => ({ step: s, label: stepLabel(s, v.side), status: at < 0 ? "todo" : i < at || (i === at && s === "delivered") ? "done" : i === at ? "now" : "todo" }));
}
/** Why the fast lane isn't offered, in plain words (the standard route is offered beside it when it can take the order). */
export const REASON_TEXT: Record<string, string> = {
  off: "The fast lane is not open.", solver_away: "The fast lane is resting right now.", killed: "The fast lane is paused for a safety check.",
  float: "The fast lane can't take an order this size right now.", gas: "The fast lane is low on network fees right now.", caps: "The fast lane has reached its limit for now.",
  validators: "The validators that prove deliveries are behind right now.", release_room: "Sales of this stock are busy.", market_closed: "The US stock market is closed.",
  near_close: "The US stock market is about to close.", watchdog: "The fast lane's safety check hasn't reported in.", clock: "STARKPad couldn't confirm the time against Starknet.",
  escrow_paused: "New fast orders are paused.", token_off: "This stock isn't open on the fast lane.", size: "This amount is outside the fast lane's limits.",
  reference_unavailable: "STARKPad couldn't read a market price to check this trade against.", reference_stale: "The market price STARKPad checks against is too old right now.",
  sources_disagree: "The market price sources disagree right now.", price_out_of_band: "The pool's price is too far from the market price right now.",
  no_route: "No price for this stock right now.", balance: "Your wallet doesn't hold enough for this order.", store: "The fast lane couldn't save your quote.", fee: "STARKPad couldn't read the fee for your wallet.",
  rate: "Too many quotes: try again shortly.", declined: "Several of your recent fast orders were sent back: the fast lane is closed to this wallet for an hour.", open_quotes: "You already have open fast quotes: use one or let it expire.",
};
export const reasonText = (r: string | null | undefined) => (r && REASON_TEXT[r]) || "The fast lane isn't available right now.";
/** The sell box's line when release room is short (spec §7). */
export const busyText = (minutes: number | null) => (minutes && minutes > 0 ? `Sales of this stock are busy. Try again in about ${Math.ceil(minutes)} minutes.` : "Sales of this stock are busy. Try again shortly.");
export const SELL_NOTE = "You receive at most the quoted amount and at least your minimum.";
