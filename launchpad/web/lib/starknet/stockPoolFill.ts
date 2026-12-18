// Instant S- stock trades (pushapp/STOCKS_ROADMAP.md, Phase 1): a buy or sale filled by the S- stock / USDC pool on
// Starknet in ONE transaction, when the pool gives at least what the normal route is expected to give. Otherwise the
// trade box keeps the normal route. Nothing here mints: a pool only ever hands over S- tokens that already exist.
//
// Pure (no network, no React): what to ask the pool venue's router, reading its answer, the choice between the two
// paths, and the calls the wallet signs. Tested in scripts/starknet-stock-pool-fill.test.mjs. quote_swap checked
// read-only against the live router on 2026-12-16: it answers Delta { amount0, amount1 } as [mag, sign, mag, sign],
// positive = paid in, negative = paid out, and errors for a pool nobody has opened.
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO, USDC } from "./constants";
import { hexFelt, i129, u256, type SnCall } from "./encode";
import { swapCalls } from "./ekubo";
import { keyFelts, stockPoolKey } from "./stockLiquidity";

export type FillSide = "buy" | "sell";
const U128 = 1n << 128n;

export const tokensOf = (sToken: string, side: FillSide): { tokenIn: string; tokenOut: string } =>
  side === "buy" ? { tokenIn: USDC.address, tokenOut: sToken } : { tokenIn: sToken, tokenOut: USDC.address };

/** quote_swap's calldata for an exact input: RouteNode { pool_key, sqrt_ratio_limit, skip_ahead }, TokenAmount. */
export function quoteFelts(sToken: string, side: FillSide, amountIn: bigint): string[] {
  if (amountIn <= 0n || amountIn >= U128) throw new Error("no amount");
  const key = stockPoolKey(sToken), { tokenIn } = tokensOf(sToken, side);
  const limit = BigInt(tokenIn) === BigInt(key.token0) ? MIN_SQRT_RATIO : MAX_SQRT_RATIO;
  return [...keyFelts(key), ...u256(limit), "0x0", hexFelt(BigInt(tokenIn)), ...i129(amountIn)];
}

const felt = (v: unknown): bigint | null => { try { return typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null; } catch { return null; } };
/** The router's Delta -> what the pool pays out for exactly `amountIn`. null = malformed, or the pool is too thin to
 *  take the whole amount (a part fill is never offered). */
export function filledOut(r: readonly string[] | null | undefined, sToken: string, side: FillSide, amountIn: bigint): bigint | null {
  if (!Array.isArray(r) || r.length < 4) return null;
  const v = r.slice(0, 4).map(felt);
  if (v.some((x) => x === null) || v[1]! > 1n || v[3]! > 1n) return null;
  const a0 = v[1] === 1n ? -v[0]! : v[0]!, a1 = v[3] === 1n ? -v[2]! : v[2]!;
  const inIs0 = BigInt(tokensOf(sToken, side).tokenIn) === BigInt(stockPoolKey(sToken).token0);
  const paid = inIs0 ? a0 : a1, got = inIs0 ? a1 : a0;
  return paid === amountIn && got < 0n ? -got : null;
}

export interface PoolFill { side: FillSide; amountIn: bigint; out: bigint; min: bigint }
/** The pool path, only when it is at least as good as the normal route's own expected amount for the same trade; null =
 *  use the normal route. No normal quote to compare with (paused, waiting, an error) = null: the pool is never used to
 *  get around a pause. */
export function pickPoolFill(a: { side: FillSide; amountIn: bigint | null; poolOut: bigint | null; routeExpect: bigint | null; slippageBps: number }): PoolFill | null {
  if (!a.amountIn || a.amountIn <= 0n || !a.poolOut || a.poolOut <= 0n || !a.routeExpect || a.routeExpect <= 0n) return null;
  if (!Number.isInteger(a.slippageBps) || a.slippageBps < 1 || a.slippageBps > 1_000) return null;
  if (a.poolOut < a.routeExpect) return null;
  const min = (a.poolOut * BigInt(10_000 - a.slippageBps)) / 10_000n;
  return min > 0n ? { side: a.side, amountIn: a.amountIn, out: a.poolOut, min } : null;
}

/** The ONE transaction signed: pay the pool, swap, take at least the minimum to the trader's own wallet, hand back
 *  anything the pool didn't take. The minimum is the one on screen. */
export function poolFillCalls(sToken: string, f: PoolFill, trader: string): SnCall[] {
  if (f.amountIn <= 0n || f.min <= 0n) throw new Error("a swap must carry a minimum");
  if (!(BigInt(trader) > 0n)) throw new Error("no wallet");
  return swapCalls({ key: stockPoolKey(sToken), ...tokensOf(sToken, f.side), amountIn: f.amountIn, minOut: f.min, recipient: trader });
}
