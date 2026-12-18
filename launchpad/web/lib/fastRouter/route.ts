// UniRouter (contracts/src/v4/router/UniRouter.sol): route types, calldata, and the pure maths the one-tap path
// signs from. No I/O. The fast path quotes from the pool state the page already holds (pushed on every swap), so a
// click makes ZERO reads before the wallet prompt - the current path makes eleven (scripts/bench/fast-router-bench.mjs).
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { quoteArcV4, type V4PoolState } from "../arcV4Quote";

export const HOP_V2 = 0;
export const HOP_V3 = 1;
export const HOP_V4 = 2;
export const HOP_VENUE = 3;
export const HOP_BOOK = 4;
/** UniRouter v2: an allowlisted aggregator called with prebuilt calldata (its output must land on the router). */
export const HOP_EXTERNAL = 5;

export const F_FEE_ON_OUT = 1;
export const F_PERMIT2 = 2;
export const F_MEASURE_OUT = 4;
export const F_UNLOCK = 8;

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

export interface Hop { kind: number; pool: Address; tokenOut: Address; fee: number; tickSpacing: number; hooks: Address; hookData: Hex }
export interface Leg { amountIn: bigint; hops: Hop[] }
export interface Route { tokenIn: Address; tokenOut: Address; amountIn: bigint; minOut: bigint; to: Address; deadline: bigint; flags: number; legs: Leg[] }

const HOP_T = "(uint8 kind,address pool,address tokenOut,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)";
export const UNI_ROUTER_ABI = parseAbi([
  `function swap((address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,address to,uint256 deadline,uint8 flags,(uint256 amountIn,${HOP_T}[] hops)[] legs) r) payable returns (uint256 out)`,
  `function swapExactOut((address tokenIn,address tokenOut,uint256 amountOut,uint256 maxIn,address to,uint256 deadline,uint8 flags,${HOP_T}[] hops) e) payable returns (uint256 amountIn)`,
  "function feeBps() view returns (uint16)",
  "function VERSION() view returns (uint256)",
  "function isTarget(address) view returns (bool)",
  "function feeWallet() view returns (address)",
  "function accruedFees(address) view returns (uint256)",
  "function sweepFees(address[] currencies)",
  "function multicall(bytes[] calls) returns (bytes[] results)",
  "function permit2Permit(((address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline) p, bytes sig)",
  "error Slippage(uint256 out, uint256 minOut)",
  "error TooMuchIn(uint256 inAmount, uint256 maxIn)",
  "error Expired()",
  "error BadRoute()",
  "error Locked()",
  "error TransferFailed()",
]);

/** One v4 hop on a pool the PoolManager knows by (currencies, fee, tickSpacing, hooks). */
export function v4Hop(tokenOut: Address, fee: number, tickSpacing: number, hooks: Address): Hop {
  return { kind: HOP_V4, pool: ZERO, tokenOut: getAddress(tokenOut), fee, tickSpacing, hooks: getAddress(hooks), hookData: "0x" };
}

/** A UniPad venue hop (LaunchRouter / PadV4Venue shape): keeps the creator tax and the venue's own settlement. */
export function venueHop(venue: Address, tokenOut: Address, isBuy: boolean): Hop {
  return { kind: HOP_VENUE, pool: getAddress(venue), tokenOut: getAddress(tokenOut), fee: isBuy ? 1 : 0, tickSpacing: 0, hooks: ZERO, hookData: "0x" };
}

/** A UniBook fill (contracts/src/v4/unipool/UniBook.sol): the book refunds what its ladder cannot absorb. */
export function bookHop(book: Address, bookId: bigint, tokenOut: Address, isBuy: boolean): Hop {
  return { kind: HOP_BOOK, pool: getAddress(book), tokenOut: getAddress(tokenOut), fee: isBuy ? 1 : 0, tickSpacing: 0, hooks: ZERO, hookData: encodeAbiParameters([{ type: "uint256" }], [bookId]) };
}

/** An allowlisted aggregator hop (UniRouter v2): `data` must send the output to the router itself. */
export function externalHop(target: Address, tokenOut: Address, data: Hex, spender: Address = ZERO): Hop {
  return { kind: HOP_EXTERNAL, pool: getAddress(target), tokenOut: getAddress(tokenOut), fee: 0, tickSpacing: 0, hooks: getAddress(spender), hookData: data };
}

export function encodeSwap(r: Route): Hex {
  return encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "swap", args: [r] });
}

/** A single-leg exact-OUTPUT swap through UniRouter.swapExactOut (contracts/src/v4/router/UniRouter.sol:292). The
 *  buyer names the token amount they want; the input (USDC) is the unspecified side, so BOTH the pool's fee-hook fee
 *  AND the router fee land in USDC (feeOut=false), never in the meme token. maxIn caps the spend; UniRouter refunds
 *  what the fill did not need. This is the ONLY buy shape that keeps the platform fee in USDC on the existing
 *  (immutable) afterSwap hooks. */
export interface ExactOut { tokenIn: Address; tokenOut: Address; amountOut: bigint; maxIn: bigint; to: Address; deadline: bigint; flags: number; hops: Hop[] }

export function encodeSwapExactOut(e: ExactOut): Hex {
  return encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "swapExactOut", args: [e] });
}

/** Does any hop need the PoolManager? Then the route runs inside one unlock. */
export function routeFlags(legs: Leg[], o: { feeOnOut: boolean; permit2?: boolean; measureOut?: boolean }): number {
  let f = 0;
  if (o.feeOnOut) f |= F_FEE_ON_OUT;
  if (o.permit2) f |= F_PERMIT2;
  if (o.measureOut) f |= F_MEASURE_OUT;
  if (legs.some((l) => l.hops.some((h) => h.kind === HOP_V4))) f |= F_UNLOCK;
  return f;
}

/** The router's fee exactly as the contract computes it (floor), on the input or on the output. */
export function routerFee(amount: bigint, feeBps: number): bigint {
  return (amount * BigInt(feeBps)) / 10_000n;
}

/**
 * Auto-slippage: the tolerance a one-tap trade signs with, from what the trade itself does to the pool. A floor of
 * 0.5% (a block of ordinary flow on a thin meme pool), plus twice the trade's own price impact (the price can move
 * that much again before inclusion), capped at 10% - above that the button refuses rather than sign a blank cheque.
 */
export const AUTO_SLIP_MIN_BPS = 50;
export const AUTO_SLIP_MAX_BPS = 1_000;
export function autoSlippageBps(impactBps: number, recentMoveBps = 0): number {
  if (!Number.isFinite(impactBps) || impactBps < 0) return AUTO_SLIP_MAX_BPS;
  const v = Math.ceil(AUTO_SLIP_MIN_BPS + 2 * impactBps + Math.max(0, recentMoveBps));
  return Math.min(AUTO_SLIP_MAX_BPS, Math.max(AUTO_SLIP_MIN_BPS, v));
}

export function applySlippage(out: bigint, bps: number): bigint {
  return (out * BigInt(10_000 - bps)) / 10_000n;
}

export interface FastQuote {
  /** what lands in the wallet, after the hook's fees and the router fee */
  out: bigint;
  minOut: bigint;
  slippageBps: number;
  impactBps: number;
  routerFee: bigint;
  /** the input the pool could not absorb (range edge): the trade is refused rather than half-filled */
  partial: boolean;
}

/**
 * Exact-in quote for a UniPad Arc launcher pool (one seeded range, fee-taking afterSwap hook), from cached state.
 * Buy: the router fee comes off the USDC input, then the hook's fee off the token output. Sell: the hook's fee off
 * the USDC output, then the router fee off what is left. Both match UniRouter + the hook to the wei on the fork.
 */
export function quoteLauncherPool(s: V4PoolState, side: "buy" | "sell", amountIn: bigint, hookFeeBps: number, feeBps: number, slipBps?: number): FastQuote {
  if (side === "buy") {
    const fee = routerFee(amountIn, feeBps);
    const q = quoteArcV4(s, "buy", amountIn - fee, 0, hookFeeBps);
    const slippageBps = slipBps ?? autoSlippageBps(q.priceImpactBps);
    return { out: q.out, minOut: applySlippage(q.out, slippageBps), slippageBps, impactBps: q.priceImpactBps, routerFee: fee, partial: q.filled < amountIn - fee };
  }
  const q = quoteArcV4(s, "sell", amountIn, 0, hookFeeBps);
  const fee = routerFee(q.out, feeBps);
  const out = q.out - fee;
  const slippageBps = slipBps ?? autoSlippageBps(q.priceImpactBps);
  return { out, minOut: applySlippage(out, slippageBps), slippageBps, impactBps: q.priceImpactBps, routerFee: fee, partial: q.filled < amountIn };
}

/**
 * Exact-OUTPUT BUY quote for a launcher pool: from a USDC budget, size the token `amountOut` and the `maxIn` cap so the
 * platform+creator hook fee is taken in USDC (on the unspecified = input side), not in the token. The router fee and
 * the hook fee both come off the USDC input, so the net into the pool is `budget - routerFee` with the hook fee modeled
 * as an input-side fee (quoteArcV4 inFeeBps). `amountOut` is cut by slippage (accept fewer tokens if the price moved
 * up before inclusion); `maxIn` stays the full budget (UniRouter refunds the unspent input). Pure; mirrors
 * quoteLauncherPool so the fork quote test can pin both.
 */
export interface ExactOutQuote { amountOut: bigint; maxIn: bigint; slippageBps: number; impactBps: number; routerFee: bigint; partial: boolean }
export function quoteLauncherBuyExactOut(s: V4PoolState, usdcBudget: bigint, hookFeeBps: number, feeBps: number, slipBps?: number): ExactOutQuote {
  const rFee = routerFee(usdcBudget, feeBps); // router fee off the USDC input
  const q = quoteArcV4(s, "buy", usdcBudget - rFee, hookFeeBps, 0); // hook fee on the INPUT side (exact-out)
  const slippageBps = slipBps ?? autoSlippageBps(q.priceImpactBps);
  const amountOut = applySlippage(q.out, slippageBps);
  return { amountOut, maxIn: usdcBudget, slippageBps, impactBps: q.priceImpactBps, routerFee: rFee, partial: q.filled < usdcBudget - rFee };
}

/** The exact-OUTPUT one-tap buy route for a launcher token: USDC in, exact token out, through UniRouter. No
 *  F_FEE_ON_OUT, so the router fee is taken in USDC off the input (matching the hook's USDC-side fee). */
export function launcherRouteExactOut(p: {
  usdc: Address; token: Address; amountOut: bigint; maxIn: bigint; to: Address; deadline: bigint;
  key: { fee: number; tickSpacing: number; hooks: Address }; permit2?: boolean;
}): ExactOut {
  const hops = [v4Hop(getAddress(p.token), p.key.fee, p.key.tickSpacing, p.key.hooks)];
  let flags = F_UNLOCK; // a v4 hop runs inside one PoolManager unlock
  if (p.permit2) flags |= F_PERMIT2;
  return { tokenIn: getAddress(p.usdc), tokenOut: getAddress(p.token), amountOut: p.amountOut, maxIn: p.maxIn, to: getAddress(p.to), deadline: p.deadline, flags, hops };
}

/** The one-tap route for a launcher token: USDC <-> token on its own v4 pool, through UniRouter. */
export function launcherRoute(p: {
  usdc: Address; token: Address; side: "buy" | "sell"; amountIn: bigint; minOut: bigint; to: Address; deadline: bigint;
  key: { fee: number; tickSpacing: number; hooks: Address }; permit2?: boolean;
}): Route {
  const [tin, tout] = p.side === "buy" ? [p.usdc, p.token] : [p.token, p.usdc];
  const legs: Leg[] = [{ amountIn: 0n, hops: [v4Hop(tout, p.key.fee, p.key.tickSpacing, p.key.hooks)] }];
  return {
    tokenIn: getAddress(tin), tokenOut: getAddress(tout), amountIn: p.amountIn, minOut: p.minOut, to: getAddress(p.to), deadline: p.deadline,
    // fee in USDC both ways: off the input on a buy, off the proceeds on a sell (never in the meme token)
    flags: routeFlags(legs, { feeOnOut: p.side === "sell", permit2: p.permit2 }),
    legs,
  };
}

/**
 * The one-tap route for a UniPad pad token that trades THROUGH its venue (LaunchRouter / PadV4Venue): the creator
 * tax and the venue's own fee are exactly today's. Buy: fee off the USDC input, min-out on what arrives (the token
 * may tax the transfer). Sell: fee off the USDC proceeds.
 */
export function venueRoute(p: { quote: Address; token: Address; venue: Address; side: "buy" | "sell"; amountIn: bigint; minOut: bigint; to: Address; deadline: bigint }): Route {
  const [tin, tout] = p.side === "buy" ? [p.quote, p.token] : [p.token, p.quote];
  const legs: Leg[] = [{ amountIn: 0n, hops: [venueHop(p.venue, tout, p.side === "buy")] }];
  return {
    tokenIn: getAddress(tin), tokenOut: getAddress(tout), amountIn: p.amountIn, minOut: p.minOut, to: getAddress(p.to), deadline: p.deadline,
    flags: routeFlags(legs, { feeOnOut: p.side === "sell", measureOut: p.side === "buy" }),
    legs,
  };
}

/** A venue quote priced at another router's fee, restated at UniRouter's (both take the fee on the quote leg). */
export function restateFee(out: bigint, fromBps: number, toBps: number): bigint {
  if (fromBps === toBps) return out;
  return (out * BigInt(10_000 - toBps)) / BigInt(10_000 - fromBps);
}

/** Preset sizes (Banana-Gun-style): buys in USDC, sells as a share of the bag. */
export const BUY_PRESETS_USDC = ["5", "25", "100", "500"] as const;
export const SELL_PRESETS_PCT = [25, 50, 100] as const;

/** A sell of `pct`% of `bal`, never more than the balance (a 100% sell is the exact balance, not a float). */
export function sellAmount(bal: bigint, pct: number): bigint {
  if (pct >= 100) return bal;
  return (bal * BigInt(Math.round(pct * 100))) / 10_000n;
}
