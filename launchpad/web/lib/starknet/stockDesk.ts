// UniStockDesk (cairo/stock_desk): the JS side, mirrored to the wei. The Starknet reserve for mirrored stocks fills a
// trader in ONE transaction at a price our server signs (EIP-712, Ethereum key, bytes32 verifyingContract, like
// oracle_pool). Everything here is pure: the digest the signer signs, the fill math the contract runs, the anchor
// trail + band it enforces, the bucket it drains, and the calls the STARKPad Stocks tab sends (approve + buy/sell
// in one multicall). Config: lib/starknet/stockDeskConfig.ts (empty until the owner deploys).
import { concat, encodeAbiParameters, keccak256, toHex } from "viem";

export const BPS = 10_000n;
export const MAX_SPREAD_BPS = 500;
export const MAX_BAND_BPS = 1_000;
export const MAX_DRIFT_BPS_DAY = 3_000;
export const MAX_PRICE_TTL = 120;
export const LOOSEN_DELAY = 2 * 86_400;
const DAY = 86_400n;
const USDC_TO_E18 = 10n ** 12n;

export const DOMAIN_TYPEHASH = keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId,bytes32 verifyingContract)"));
export const NAME_HASH = keccak256(toHex("UniStockDesk"));
export const VERSION_HASH = keccak256(toHex("1"));
export const PRICE_TYPEHASH = keccak256(toHex("Price(bytes32 token,uint256 price,uint64 issuedAt,uint64 expiry)"));
/** Starknet mainnet / Sepolia chain ids (felt of "SN_MAIN" / "SN_SEPOLIA") */
export const SN_MAIN = 0x534e5f4d41494en;
export const SN_SEPOLIA = 0x534e5f5345504f4c4941n;

const u256s = (xs: bigint[]) => encodeAbiParameters(xs.map(() => ({ type: "uint256" })), xs);

/** The digest the price signer signs: exactly UniStockDesk::price_digest_for. */
export function priceDigest(a: { chainId: bigint; desk: string; token: string; price: bigint; issuedAt: number; expiry: number }): `0x${string}` {
  const ds = keccak256(u256s([BigInt(DOMAIN_TYPEHASH), BigInt(NAME_HASH), BigInt(VERSION_HASH), a.chainId, BigInt(a.desk)]));
  const sh = keccak256(u256s([BigInt(PRICE_TYPEHASH), BigInt(a.token), a.price, BigInt(a.issuedAt), BigInt(a.expiry)]));
  return keccak256(concat(["0x1901", ds, sh]));
}

const pow10 = (n: number) => 10n ** BigInt(n);

/** USDC (6 dp) in -> tokens out + USDC fee (fee rounds up, tokens down: as the contract). price = USD 1e18 per whole token. */
export function buyMath(usdcIn: bigint, price: bigint, decimals: number, spreadBps: number): { out: bigint; fee: bigint } {
  const fee = (usdcIn * BigInt(spreadBps) + BPS - 1n) / BPS;
  return { out: ((usdcIn - fee) * USDC_TO_E18 * pow10(decimals)) / price, fee };
}

/** Tokens in -> USDC out + USDC fee. */
export function sellMath(amountIn: bigint, price: bigint, decimals: number, spreadBps: number): { out: bigint; fee: bigint } {
  const gross = (amountIn * price) / pow10(decimals) / USDC_TO_E18;
  const fee = (gross * BigInt(spreadBps) + BPS - 1n) / BPS;
  return { out: gross - fee, fee };
}

/** The anchor after trailing `price` for `elapsed` s (at most max_drift_bps_day per day, capped at one day). */
export function trail(anchor: bigint, price: bigint, elapsed: number, maxDriftBpsDay: number): bigint {
  const e = BigInt(Math.min(Math.max(elapsed, 0), 86_400));
  const room = (anchor * BigInt(maxDriftBpsDay) * e) / BPS / DAY;
  if (price > anchor) return price - anchor > room ? anchor + room : price;
  return anchor - price > room ? anchor - room : price;
}

export function inBand(anchor: bigint, price: bigint, bandBps: number): boolean {
  const d = price > anchor ? price - anchor : anchor - price;
  return d * BPS <= anchor * BigInt(bandBps);
}

/** Would the contract accept this price now? (same checks, same order as UniStockDesk::_price) */
export function priceOk(st: { anchor: bigint; anchorAt: number; bandBps: number; maxDriftBpsDay: number }, p: { price: bigint; issuedAt: number; expiry: number }, now: number): { ok: true; anchor: bigint } | { ok: false; why: string } {
  if (p.price <= 0n) return { ok: false, why: "BadPrice: zero" };
  if (now < p.issuedAt || now > p.expiry) return { ok: false, why: "BadPrice: expired" };
  if (p.expiry - p.issuedAt > MAX_PRICE_TTL) return { ok: false, why: "BadPrice: ttl" };
  const anchor = trail(st.anchor, p.price, now - st.anchorAt, st.maxDriftBpsDay);
  if (!inBand(anchor, p.price, st.bandBps)) return { ok: false, why: "BadPrice: band" };
  return { ok: true, anchor };
}

/** A bucket's level now (refill by perSec up to cap). */
export function bucketLevel(b: { cap: bigint; perSec: bigint; level: bigint; at: number }, now: number): bigint {
  const grown = b.level + b.perSec * BigInt(Math.max(0, now - b.at));
  return grown > b.cap ? b.cap : grown;
}

/** Does this change loosen anything (then it waits LOOSEN_DELAY)? */
export interface DeskLimits { buyCap: bigint; buyPerSec: bigint; sellCap: bigint; sellPerSec: bigint; maxTx: bigint }
export function loosens(cur: DeskLimits, next: DeskLimits): boolean {
  return next.buyCap > cur.buyCap || next.buyPerSec > cur.buyPerSec || next.sellCap > cur.sellCap || next.sellPerSec > cur.sellPerSec || next.maxTx > cur.maxTx;
}

// ─── the deployed desk + its stocks (lib/starknet/stockDeskConfig.ts reads the generated JSON) ───
export interface DeskStock { token: string; ticker: string; name: string; decimals: number; arcToken: string }
export interface DeskConfig { desk: string; usdc: string; signer: string; chainId: string; stocks: DeskStock[] }

// ─── calls (starknet.js Call shape) ───
const u256Cd = (x: bigint) => [toHex(x & ((1n << 128n) - 1n)), toHex(x >> 128n)];
export interface SignedPrice { price: bigint; issuedAt: number; expiry: number; v: number; r: bigint; s: bigint }
const priceCd = (p: SignedPrice) => [...u256Cd(p.price), toHex(p.issuedAt), toHex(p.expiry), toHex(p.v), ...u256Cd(p.r), ...u256Cd(p.s)];

/** One click: approve USDC + buy, in one multicall. */
export function buyCalls(desk: string, usdc: string, token: string, usdcIn: bigint, minOut: bigint, p: SignedPrice) {
  return [
    { contractAddress: usdc, entrypoint: "approve", calldata: [desk, ...u256Cd(usdcIn)] },
    { contractAddress: desk, entrypoint: "buy", calldata: [token, ...u256Cd(usdcIn), ...u256Cd(minOut), ...priceCd(p)] },
  ];
}

/** One click: approve the stock + sell, in one multicall. */
export function sellCalls(desk: string, token: string, amountIn: bigint, minUsdc: bigint, p: SignedPrice) {
  return [
    { contractAddress: token, entrypoint: "approve", calldata: [desk, ...u256Cd(amountIn)] },
    { contractAddress: desk, entrypoint: "sell", calldata: [token, ...u256Cd(amountIn), ...u256Cd(minUsdc), ...priceCd(p)] },
  ];
}

/** min out after the trader's slippage (bps), never above the quote. */
export const withSlippage = (out: bigint, bps: number) => (out * (BPS - BigInt(bps))) / BPS;

// ─── the instant quote (prices + signer injected; lib/server/starknet/stockDeskServer.ts wires the live ones) ───
// A quote never waits on a network read: it signs the cached confirmed price, so it answers in milliseconds, and the
// fill on Starknet lands in ~1-4 s.

/** How long a signed price is good for: long enough to sign a wallet prompt, short enough that a stale price is
 *  worth less than the spread (the contract allows at most 120 s). */
export const SIGNED_TTL_S = 25;
/** A cached market price older than this is not signed: the tab says "price updating" instead. */
export const MAX_PRICE_AGE_S = 60;
export const DEFAULT_SLIPPAGE_BPS = 30;

export interface DeskOnchain {
  decimals: number;
  spreadBps: number;
  bandBps: number;
  maxDriftBpsDay: number;
  anchor: bigint;
  anchorAt: number;
  listed: boolean;
  halted: boolean;
  paused: boolean;
  /** USDC (6 dp) that can trade now per side (bucket + per-trade cap) */
  roomBuy: bigint;
  roomSell: bigint;
  /** the desk's balances */
  stockHeld: bigint;
  usdcHeld: bigint;
}

export interface QuoteIn {
  desk: string;
  chainId: bigint;
  token: string;
  side: "buy" | "sell";
  /** buy: USDC (6 dp) in; sell: stock raw units in */
  amount: bigint;
  slippageBps?: number;
  /** for the messages only */
  ticker?: string;
  now: number;
  /** USD per whole token from the confirmed market (null = not confirmed) and when it was read (unix s) */
  priceUsd: number | null;
  priceAt: number;
  onchain: DeskOnchain;
  sign: (digest: `0x${string}`) => Promise<{ r: bigint; s: bigint; v: number }>;
}

export type Quote =
  | { ok: true; side: "buy" | "sell"; amountIn: string; out: string; minOut: string; fee: string; priceUsd: number; spreadBps: number; maxIn: string; signed: { price: string; issuedAt: number; expiry: number; v: number; r: string; s: string } }
  | { ok: false; why: string; maxIn?: string };

// ─── gradual funding: what the desk can fill RIGHT NOW from what it actually holds ───
// The desk launches with any amount and grows: every number here is derived from the live balances and the live
// rate-limit room, never from a planned inventory. The contract enforces the same thing on chain ('Reserve: low').

export type SideState = "open" | "not-listed" | "no-inventory" | "no-price" | "halted" | "paused";
export interface DeskCapacity {
  /** largest USDC (6 dp) a buy can spend now: min(rate-limit room, USDC that buys every stock the desk holds) */
  maxBuyUsdc: bigint;
  /** largest stock amount (raw) a sale can bring now: min(room, the desk's USDC) in stock units */
  maxSellRaw: bigint;
  /** the USDC (6 dp) side of that sale (out + fee) */
  maxSellUsdc: bigint;
  /** which of the two caps binds (for the message) */
  buyBy: "inventory" | "limit";
  sellBy: "inventory" | "limit";
  buy: SideState;
  sell: SideState;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** `price` = USD 1e18 per whole token (0n = no confirmed price: nothing is fillable). */
export function deskCapacity(o: DeskOnchain, price: bigint): DeskCapacity {
  const base: SideState = o.paused ? "paused" : !o.listed ? "not-listed" : o.halted ? "halted" : "open";
  // USDC whose net (after the fee) buys exactly the stock held; the fee rounds up in buyMath, so one unit less is safe
  const allStockNet = price > 0n ? (o.stockHeld * price) / pow10(o.decimals) / USDC_TO_E18 : 0n;
  const allStockGross = o.spreadBps < 10_000 ? (allStockNet * BPS) / (BPS - BigInt(o.spreadBps)) : 0n;
  const maxBuyUsdc = min(o.roomBuy, allStockGross);
  const maxSellUsdc = min(o.roomSell, o.usdcHeld);
  const maxSellRaw = price > 0n ? (maxSellUsdc * USDC_TO_E18 * pow10(o.decimals)) / price : 0n;
  return {
    maxBuyUsdc, maxSellUsdc, maxSellRaw,
    buyBy: allStockGross <= o.roomBuy ? "inventory" : "limit",
    sellBy: o.usdcHeld <= o.roomSell ? "inventory" : "limit",
    buy: base !== "open" ? base : o.stockHeld === 0n ? "no-inventory" : "open",
    sell: base !== "open" ? base : o.usdcHeld === 0n ? "no-inventory" : "open",
  };
}

/** The words a user sees for a side that can't trade. Never an error: a stock the desk hasn't stocked yet is "not available yet". */
export function sideText(s: SideState, side: "buy" | "sell", ticker: string): string {
  switch (s) {
    case "paused": return "Trading is paused";
    case "halted": return `${ticker} is halted`;
    case "not-listed": return `${ticker} is not available yet`;
    case "no-price": return "Market price not confirmed right now (market closed or sources disagree)";
    case "no-inventory": return side === "buy" ? `${ticker} is not available yet: the desk is still being stocked` : "Selling is not available yet: the desk has no USDC yet";
    default: return "";
  }
}

const usdcText = (raw: bigint) => (Number(raw) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** USD (float) -> the contract's 18-dp price, to 9 significant decimals so the float's noise never reaches the chain. */
export function toPriceE18(usd: number): bigint {
  if (!(usd > 0) || !Number.isFinite(usd)) return 0n;
  return BigInt(Math.round(usd * 1e9)) * 10n ** 9n;
}

export async function buildQuote(q: QuoteIn): Promise<Quote> {
  const o = q.onchain;
  const ticker = q.ticker ?? "This stock";
  if (o.paused) return { ok: false, why: "Trading is paused" };
  if (!o.listed) return { ok: false, why: `${ticker} is not available yet` };
  if (o.halted) return { ok: false, why: `${ticker} is halted` };
  if (q.side === "buy" ? o.stockHeld === 0n : o.usdcHeld === 0n) return { ok: false, why: sideText("no-inventory", q.side, ticker) };
  if (q.amount <= 0n) return { ok: false, why: "Enter an amount" };
  if (q.priceUsd === null || !(q.priceUsd > 0)) return { ok: false, why: "Market price not confirmed right now (market closed or sources disagree)" };
  if (q.now - q.priceAt > MAX_PRICE_AGE_S) return { ok: false, why: "Price updating, try again in a few seconds" };
  const price = toPriceE18(q.priceUsd);
  const issuedAt = q.now - 1; // a block stamped a second early still accepts it
  const expiry = issuedAt + SIGNED_TTL_S;
  // the same checks the contract runs at the block's time: a quote it would refuse is never shown
  const chk = priceOk({ anchor: o.anchor, anchorAt: o.anchorAt, bandBps: o.bandBps, maxDriftBpsDay: o.maxDriftBpsDay }, { price, issuedAt, expiry }, q.now);
  if (!chk.ok) return { ok: false, why: chk.why === "BadPrice: band" ? "Price moved faster than the reserve's safety band: try again shortly" : chk.why };
  const m = q.side === "buy" ? buyMath(q.amount, price, o.decimals, o.spreadBps) : sellMath(q.amount, price, o.decimals, o.spreadBps);
  if (m.out <= 0n) return { ok: false, why: "Amount too small" };
  // the trade is capped by what the desk holds now and by its rate-limit room, whichever is smaller
  const cap = deskCapacity(o, price);
  const maxIn = q.side === "buy" ? cap.maxBuyUsdc : cap.maxSellRaw;
  const usdcSide = q.side === "buy" ? q.amount : m.out + m.fee;
  const capUsdc = q.side === "buy" ? cap.maxBuyUsdc : cap.maxSellUsdc;
  const by = q.side === "buy" ? cap.buyBy : cap.sellBy;
  const over = usdcSide > capUsdc || (q.side === "buy" ? m.out > o.stockHeld : m.out + m.fee > o.usdcHeld);
  if (over) {
    return {
      ok: false,
      maxIn: maxIn.toString(),
      why: by === "inventory"
        ? `The desk can fill up to ${usdcText(capUsdc)} USDC right now (what it holds today; it grows as it is stocked)`
        : `Above the desk's limit right now: up to ${usdcText(capUsdc)} USDC`,
    };
  }
  const digest = priceDigest({ chainId: q.chainId, desk: q.desk, token: q.token, price, issuedAt, expiry });
  const sig = await q.sign(digest);
  return {
    ok: true,
    side: q.side,
    amountIn: q.amount.toString(),
    out: m.out.toString(),
    minOut: withSlippage(m.out, q.slippageBps ?? DEFAULT_SLIPPAGE_BPS).toString(),
    fee: m.fee.toString(),
    priceUsd: q.priceUsd,
    spreadBps: o.spreadBps,
    maxIn: maxIn.toString(),
    signed: { price: price.toString(), issuedAt, expiry, v: sig.v, r: sig.r.toString(), s: sig.s.toString() },
  };
}

/** The quote's signed price in the shape the call builders take. */
export function signedOf(qt: Extract<Quote, { ok: true }>): SignedPrice {
  const s = qt.signed;
  return { price: BigInt(s.price), issuedAt: s.issuedAt, expiry: s.expiry, v: s.v, r: BigInt(s.r), s: BigInt(s.s) };
}
