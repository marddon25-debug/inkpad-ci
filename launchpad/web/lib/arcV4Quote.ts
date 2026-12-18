// Local, instant quotes for ArcV4Launcher pools: Uniswap v4 exact-input swap maths over the launch's ONE seeded
// liquidity range, from pool state the page already has (sqrtPriceX96 + liquidity, pushed by the live stream or read
// once). No network per keystroke. Pure; checked against the chain's own quote in scripts/arc-v4-quote.test.mjs.
//
// Model (mirrors v4-core SwapMath for a single active range):
//   - LP fee (pips, 1e6 = 100%) comes off the INPUT before the price moves.
//   - Hook fees are bps: `inFeeBps` taken from the input before the swap, `outFeeBps` from the output after it.
//   - The range edge caps the fill; `filled` < amountIn then (the quote shows what a real swap would do).
import { arcCandidateSqrtPriceAtTick } from "./arcCandidatePreparation";

const Q96 = 1n << 96n;
const PIPS = 1_000_000n;
const BPS = 10_000n;

export interface V4PoolState {
  sqrtPriceX96: bigint;
  liquidity: bigint;
  lower: number; // range ticks
  upper: number;
  tokenIsCurrency0: boolean;
  lpFeePips: number;
}
export interface V4Quote { out: bigint; filled: bigint; sqrtAfter: bigint; priceImpactBps: number }

const divUp = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Exact-input quote. `side` buy = quote (USDC) in, token out; sell = token in, USDC out. */
export function quoteArcV4(s: V4PoolState, side: "buy" | "sell", amountIn: bigint, inFeeBps = 0, outFeeBps = 0): V4Quote {
  const zero: V4Quote = { out: 0n, filled: 0n, sqrtAfter: s.sqrtPriceX96, priceImpactBps: 0 };
  if (amountIn <= 0n || s.liquidity <= 0n || s.sqrtPriceX96 <= 0n) return zero;
  const L = s.liquidity;
  const sa = arcCandidateSqrtPriceAtTick(s.lower);
  const sb = arcCandidateSqrtPriceAtTick(s.upper);
  const sp = s.sqrtPriceX96 < sa ? sa : s.sqrtPriceX96 > sb ? sb : s.sqrtPriceX96;
  const afterHookIn = (amountIn * (BPS - BigInt(inFeeBps))) / BPS;
  const net = (afterHookIn * (PIPS - BigInt(s.lpFeePips))) / PIPS;
  // Which currency goes in: buying the token pays currency1 when the token is currency0 (oneForZero), and so on.
  const zeroForOne = side === "buy" ? !s.tokenIsCurrency0 : s.tokenIsCurrency0;
  let next: bigint, out: bigint, usedNet: bigint;
  if (zeroForOne) {
    // currency0 in, price falls: sqrtNext = L*sp / (L + net*sp/Q96)   (rounded up, as getNextSqrtPriceFromAmount0RoundingUp)
    const ideal = divUp(L * Q96 * sp, L * Q96 + net * sp);
    next = ideal < sa ? sa : ideal;
    out = (L * (sp - next)) / Q96; // currency1 out
    usedNet = next === ideal ? net : divUp(L * Q96 * (sp - next), next * sp);
  } else {
    // currency1 in, price rises: sqrtNext = sp + net*Q96/L
    const ideal = sp + (net * Q96) / L;
    next = ideal > sb ? sb : ideal;
    out = (L * Q96 * (next - sp)) / next / sp; // currency0 out
    usedNet = next === ideal ? net : divUp(L * (next - sp), Q96);
  }
  const outNet = (out * (BPS - BigInt(outFeeBps))) / BPS;
  // What of amountIn the swap actually took (a partial fill at the range edge returns the rest).
  const filled = usedNet >= net ? amountIn : divUp(divUp(usedNet * PIPS, PIPS - BigInt(s.lpFeePips)) * BPS, BPS - BigInt(inFeeBps));
  const p0 = Number(sp) ** 2, p1 = Number(next) ** 2;
  const priceImpactBps = p0 > 0 ? Math.round(Math.abs(p1 / p0 - 1) * 10_000) : 0;
  return { out: outNet, filled: filled > amountIn ? amountIn : filled, sqrtAfter: next, priceImpactBps };
}
