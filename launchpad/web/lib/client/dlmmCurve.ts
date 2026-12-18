/** Deriving a HoodPool dynamic-bonding-curve config from what a creator actually types.
 *
 *  A creator gives an opening market cap, a supply and a graduation multiple. The contract
 *  wants Q64.64 sqrt prices and per-segment virtual liquidity. Everything here is that
 *  translation, and it is the single place it happens.
 *
 *  WHY THIS FILE IS PARANOID. The v3 path on this pad once opened pools at a $1 fully-diluted
 *  cap because the price was assembled from the wrong reference units - 300 USDC bought 99% of
 *  the supply and the token was worth $2.23. The arithmetic below has the same shape and the
 *  same failure mode, so: every quantity carries its units in the name, nothing is a float,
 *  and `scripts/dlmm-curve-fork.mjs` checks the output against the DEPLOYED contract on an Arc
 *  fork rather than against this file's own assumptions.
 *
 *  THE CONVENTION, from HoodCurve.sol:
 *      sqrtP is Q64.64, so sqrtP / 2**64 is the real square-root price.
 *      price = (sqrtP / 2**64)**2, in QUOTE RAW UNITS PER BASE RAW UNIT. Raw, not whole:
 *      Arc's USDC is 6dp against an 18dp token, so the whole-unit price and the raw price
 *      differ by 1e12 and mixing them is exactly the $2.23 bug.
 *      quote over a segment = L * (sqrtPu - sqrtPl) / 2**64
 *      base  over a segment = L * 2**64 * (sqrtPu - sqrtPl) / (sqrtPu * sqrtPl)
 */

export const Q64 = 1n << 64n;

/** Bounds carried from Meteora's DBC config validation; HoodCurve.validate enforces them. */
export const MIN_SQRT_PRICE = 4_295_048_016n;
export const MAX_SQRT_PRICE = 79_226_673_521_066_979_257_578_248_091n;

/** HoodLaunchpad's fee scale and floor. */
export const FEE_DENOMINATOR = 1_000_000_000n;
export const MIN_BASE_FEE = 2_500_000n; // 0.25%
export const MAX_TOTAL_FEE = 990_000_000n; // 99%

/** Integer square root, floor. Newton's method on bigints - no float anywhere near a price. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of a negative");
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

export class CurveError extends Error {}

export type CurveInput = {
  /** Opening fully-diluted cap, in WHOLE quote units (e.g. 5000 means $5,000). Ignored when
   *  `openMcapQuoteRaw` is given. */
  openMcapUnits: bigint;
  /** Opening fully-diluted cap in RAW quote units. The create page sends this: a cap written in
   *  whole units cannot say "2.5 WETH", and whole units are a $2,688 step on an ETH pair. */
  openMcapQuoteRaw?: bigint;
  /** Total token supply, in WHOLE base units (e.g. 1_000_000_000). */
  supplyUnits: bigint;
  quoteDecimals: number;
  baseDecimals: number;
  /** Graduation happens when the curve price reaches this multiple of the opening price.
   *  A multiple of the PRICE, which is also the multiple of the fully-diluted cap. */
  graduateAtMultiple: bigint;
};

export type CurveOutput = {
  sqrtStartPrice: bigint;
  segments: { sqrtPriceUpper: bigint; liquidity: bigint }[];
  /** What the contract will mint, recomputed with the contract's own rounding. */
  baseSupplyRaw: bigint;
  /** Quote raised if the curve is bought out, the contract's rounding. */
  capacityQuoteRaw: bigint;
  /** What to pass as migrationQuoteThreshold: strictly inside capacity. */
  migrationQuoteThreshold: bigint;
};

/** base released over one segment - TRANSCRIBED from HoodCurve.baseInSegment, rounding down. */
export function baseInSegment(sqrtPl: bigint, sqrtPu: bigint, liquidity: bigint): bigint {
  if (sqrtPu <= sqrtPl) return 0n;
  const numerator = (liquidity * (sqrtPu - sqrtPl)) / sqrtPu;
  return (numerator * Q64) / sqrtPl;
}

/** quote absorbed over one segment - TRANSCRIBED from HoodCurve.quoteInSegment, rounding UP. */
export function quoteInSegment(sqrtPl: bigint, sqrtPu: bigint, liquidity: bigint): bigint {
  if (sqrtPu <= sqrtPl) return 0n;
  const n = liquidity * (sqrtPu - sqrtPl);
  return n % Q64 === 0n ? n / Q64 : n / Q64 + 1n;
}

/**
 * Turn a creator's three numbers into a config the contract will accept.
 *
 * One segment, deliberately. Meteora allows sixteen and the contract allows sixteen, but a
 * multi-segment curve is a shape a creator has to be able to reason about, and nobody can
 * reason about a shape they did not choose. One constant-product range from the opening price
 * to the graduation price is the honest default; richer curves belong behind an explicit
 * control, not a hidden default.
 */
export function deriveCurve(p: CurveInput): CurveOutput {
  if (p.baseDecimals < 0 || p.baseDecimals > 18 || p.quoteDecimals < 0 || p.quoteDecimals > 18) {
    throw new CurveError("Decimals out of range.");
  }
  const quoteRaw = p.openMcapQuoteRaw ?? p.openMcapUnits * 10n ** BigInt(p.quoteDecimals);
  if (quoteRaw <= 0n) throw new CurveError("Opening market cap must be positive.");
  if (p.supplyUnits <= 0n) throw new CurveError("Supply must be positive.");
  if (p.graduateAtMultiple < 2n) throw new CurveError("Graduation multiple must be at least 2x.");

  const baseRaw = p.supplyUnits * 10n ** BigInt(p.baseDecimals);

  // sqrtP0 = sqrt(quoteRaw / baseRaw) * 2**64, computed as one isqrt so the division never
  // happens in a lower precision than the square root that consumes it.
  const sqrtStartPrice = isqrt((quoteRaw * Q64 * Q64) / baseRaw);
  if (sqrtStartPrice < MIN_SQRT_PRICE) {
    throw new CurveError("Opening price is below the curve's minimum. Raise the market cap or cut the supply.");
  }
  if (sqrtStartPrice >= MAX_SQRT_PRICE) {
    throw new CurveError("Opening price is above the curve's maximum. Lower the market cap or raise the supply.");
  }

  // price scales by the multiple, so sqrt(price) scales by sqrt(multiple).
  const sqrtPriceUpper = isqrt(sqrtStartPrice * sqrtStartPrice * p.graduateAtMultiple);
  if (sqrtPriceUpper <= sqrtStartPrice) throw new CurveError("Graduation price did not exceed the opening price.");
  if (sqrtPriceUpper > MAX_SQRT_PRICE) {
    throw new CurveError("Graduation price is above the curve's maximum. Lower the multiple or the market cap.");
  }

  // Invert baseInSegment for L, then round the answer DOWN so the supply the contract mints
  // never exceeds what the creator asked for. Minting more than requested would silently
  // dilute them; minting a hair less is invisible.
  const dSqrt = sqrtPriceUpper - sqrtStartPrice;
  const liquidity = (baseRaw * sqrtPriceUpper * sqrtStartPrice) / (Q64 * dSqrt);
  if (liquidity === 0n) throw new CurveError("Curve liquidity rounded to zero. Raise the supply.");

  const segments = [{ sqrtPriceUpper, liquidity }];
  // Recomputed with the CONTRACT's arithmetic, not with `baseRaw`. These are what will
  // actually exist on chain, and a UI that shows the request rather than the result is the
  // same class of lie as the $2.23 cap.
  const baseSupplyRaw = baseInSegment(sqrtStartPrice, sqrtPriceUpper, liquidity);
  const capacityQuoteRaw = quoteInSegment(sqrtStartPrice, sqrtPriceUpper, liquidity);
  if (baseSupplyRaw === 0n) throw new CurveError("Curve would mint no tokens.");
  if (capacityQuoteRaw === 0n) throw new CurveError("Curve would raise nothing.");

  // 90% of capacity. `> capacity` reverts ThresholdUnreachable, and `== capacity` is legal but
  // leaves no room for the contract's rounding to land a wei above ours, which would turn a
  // valid config into a revert the creator cannot diagnose.
  const migrationQuoteThreshold = (capacityQuoteRaw * 9n) / 10n;
  if (migrationQuoteThreshold === 0n) throw new CurveError("Migration threshold rounded to zero.");

  return { sqrtStartPrice, segments, baseSupplyRaw, capacityQuoteRaw, migrationQuoteThreshold };
}

/** The opening fully-diluted cap the derived curve ACTUALLY produces, in whole quote units.
 *  Derived back from the curve rather than echoed from the input, so a rounding error in the
 *  derivation shows up here instead of hiding behind the number the creator typed. */
export function openingMcapUnits(out: CurveOutput, quoteDecimals: number, baseDecimals: number): number {
  const priceX128 = out.sqrtStartPrice * out.sqrtStartPrice; // raw quote per raw base, Q64.128-ish
  const fdvQuoteRaw = (priceX128 * out.baseSupplyRaw) / (Q64 * Q64);
  return Number(fdvQuoteRaw) / 10 ** quoteDecimals;
}
