// STARKPad DEX: Ekubo's concentrated-liquidity swap math in TypeScript (pure, bigint, no I/O).
//
// A port of Ekubo core's math (ekubo/math: ticks, sqrt_ratio, delta, fee, swap) so a pool is quoted
// locally from its state (sqrt ratio, active liquidity, initialized ticks) instead of one quoter
// call per size. Prices are token1 per token0, sqrt ratios are 128.128 fixed point, ticks are powers
// of 1.000001. Rounding follows the core: the pool never gives out more than the math allows.
//
// Known difference from the chain, bounded and harmless: the core also stops a swap step at the
// edge of every 251-bit tick-bitmap word even when no tick is initialized there, and each step
// rounds once. This port steps only at initialized ticks, so on a swap that crosses such word edges
// its output can be a few base units higher than the chain's. Every route is verified on chain
// before it is offered for signing (lib/server/starknet/dex/engine.ts), so this never reaches a user.

export const TWO_128 = 1n << 128n;
export const MAX_TICK = 88722883;
export const MIN_TICK = -88722883;
/** The sqrt-ratio limits Ekubo's router passes for an unbounded swap (below/above every tick). */
export const MIN_SQRT_LIMIT = 18446748437148339061n;
export const MAX_SQRT_LIMIT = 6277100250585753475930931601400621808602321654880405518632n;

// --- ticks ---------------------------------------------------------------------------------------

const P = 256n;
const ONE = 1n << P;
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << (BigInt(n.toString(2).length) / 2n + 1n);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}
/** sqrt(1.000001)^(2^i) in 2^256 fixed point, i = 0..27 (|tick| < 2^27). */
const POW: bigint[] = (() => {
  const out = [isqrt((1000001n * ONE * ONE) / 1000000n)];
  for (let i = 1; i < 28; i++) out.push((out[i - 1] * out[i - 1] + (ONE >> 1n)) >> P);
  return out;
})();

const tickCache = new Map<number, bigint>();
/** sqrt(1.000001^tick) · 2^128, to well under one unit of the 128-bit fraction. */
export function tickToSqrtRatio(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`tick out of range: ${tick}`);
  const hit = tickCache.get(tick);
  if (hit !== undefined) return hit;
  let r = ONE;
  const m = Math.abs(tick);
  for (let i = 0; i < 28; i++) if (m & (1 << i)) r = (r * POW[i] + (ONE >> 1n)) >> P;
  if (tick < 0) r = (ONE * ONE) / r;
  const v = (r + (1n << (P - 129n))) >> (P - 128n);
  if (tickCache.size > 200_000) tickCache.clear();
  tickCache.set(tick, v);
  return v;
}

// --- fee -----------------------------------------------------------------------------------------

/** The fee on `amount` at `fee` (a 0.128 fraction), rounded up. */
export const computeFee = (amount: bigint, fee: bigint): bigint => {
  const n = amount * fee;
  return (n >> 128n) + ((n & (TWO_128 - 1n)) !== 0n ? 1n : 0n);
};
/** The input that leaves `afterFee` once the fee is taken, rounded up. */
export const amountBeforeFee = (afterFee: bigint, fee: bigint): bigint => {
  const d = TWO_128 - fee;
  const n = afterFee << 128n;
  return n / d + (n % d !== 0n ? 1n : 0n);
};

// --- deltas --------------------------------------------------------------------------------------

const divUp = (a: bigint, b: bigint) => a / b + (a % b !== 0n ? 1n : 0n);

/** token0 between two sqrt ratios at liquidity L. */
export function amount0Delta(a: bigint, b: bigint, L: bigint, roundUp: boolean): bigint {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  if (L === 0n || lo === hi) return 0n;
  const n = (L << 128n) * (hi - lo);
  const r0 = roundUp ? divUp(n, hi) : n / hi;
  return roundUp ? divUp(r0, lo) : r0 / lo;
}
/** token1 between two sqrt ratios at liquidity L. */
export function amount1Delta(a: bigint, b: bigint, L: bigint, roundUp: boolean): bigint {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  if (L === 0n || lo === hi) return 0n;
  const n = L * (hi - lo);
  return roundUp ? divUp(n, TWO_128) : n >> 128n;
}

// --- next sqrt ratio (exact input only: amounts are added to the pool) -----------------------------

/** Adding `amount` of token0 lowers the price; rounded up (in the pool's favour). null = overflow. */
export function nextSqrtFromAmount0In(sqrt: bigint, L: bigint, amount: bigint): bigint | null {
  if (amount === 0n) return sqrt;
  if (L === 0n) return null;
  const num = L << 128n;
  // Precise form first (L·2^128·sqrt / (L·2^128 + amount·sqrt)); the core falls back to the
  // overflow-safe num / (num / sqrt + amount) only when amount·sqrt does not fit in 256 bits.
  const product = amount * sqrt;
  if (product < 1n << 256n && num + product < 1n << 256n) return divUp(num * sqrt, num + product);
  const denom = num / sqrt + amount;
  return divUp(num, denom);
}
/** Adding `amount` of token1 raises the price; rounded down. */
export function nextSqrtFromAmount1In(sqrt: bigint, L: bigint, amount: bigint): bigint | null {
  if (amount === 0n) return sqrt;
  if (L === 0n) return null;
  const next = sqrt + (amount << 128n) / L;
  return next >= 1n << 256n ? null : next;
}

// --- one swap step -------------------------------------------------------------------------------

export interface StepResult {
  consumed: bigint;
  out: bigint;
  sqrtNext: bigint;
}

/** One exact-input step toward `limit` (Ekubo's swap_result with a positive amount). */
export function swapStep(sqrt: bigint, L: bigint, limit: bigint, amount: bigint, isToken1: boolean, fee: bigint): StepResult {
  if (amount === 0n || sqrt === limit) return { consumed: 0n, out: 0n, sqrtNext: sqrt };
  if (L === 0n) return { consumed: 0n, out: 0n, sqrtNext: limit };
  const increasing = isToken1;
  const afterFee = amount - computeFee(amount, fee);
  const next = isToken1 ? nextSqrtFromAmount1In(sqrt, L, afterFee) : nextSqrtFromAmount0In(sqrt, L, afterFee);
  if (next !== null && (increasing ? next <= limit : next >= limit)) {
    if (next === sqrt) return { consumed: amount, out: 0n, sqrtNext: sqrt };
    const out = isToken1 ? amount0Delta(next, sqrt, L, false) : amount1Delta(next, sqrt, L, false);
    return { consumed: amount, out, sqrtNext: next };
  }
  const spec = isToken1 ? amount1Delta(limit, sqrt, L, true) : amount0Delta(limit, sqrt, L, true);
  const out = isToken1 ? amount0Delta(limit, sqrt, L, false) : amount1Delta(limit, sqrt, L, false);
  return { consumed: amountBeforeFee(spec, fee), out, sqrtNext: limit };
}

// --- a pool --------------------------------------------------------------------------------------

/**
 * A concentrated-liquidity pool's swap state. `ticks` = initialized ticks ascending, `nets` = the
 * liquidity added when the price crosses each one upward. `idx` = how many initialized ticks are at
 * or below the current tick (the next one up is ticks[idx], the next one down ticks[idx - 1]).
 */
export interface ClState {
  sqrt: bigint;
  liquidity: bigint;
  tick: number;
  idx: number;
  fee: bigint;
  ticks: number[];
  nets: bigint[];
  /** The tick map covers the whole price axis (false: only a band around the price was read, and a
   *  swap that would leave the band is reported as not filled, never as filled at zero liquidity). */
  complete?: boolean;
  /** With complete === false: the tick range that was read (no initialized tick inside it is missing). */
  bandLo?: number;
  bandHi?: number;
}

/** idx for a tick (binary search). */
export function indexOfTick(ticks: number[], tick: number): number {
  let lo = 0, hi = ticks.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ticks[m] <= tick) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Active liquidity implied by the tick map at `tick` (Σ nets of ticks at or below it): a pool whose
 *  on-chain liquidity disagrees with this has a stale tick map and must not be quoted locally. */
export function liquidityAt(ticks: number[], nets: bigint[], tick: number): bigint {
  let L = 0n;
  for (let i = 0; i < ticks.length && ticks[i] <= tick; i++) L += nets[i];
  return L;
}

export interface ClSwap {
  /** Input actually taken (less than asked when the pool runs out of range). */
  consumed: bigint;
  out: bigint;
  /** Fully filled. */
  full: boolean;
  /** Price crossings (initialized ticks), a proxy for the gas the core spends. */
  crossings: number;
  after: Pick<ClState, "sqrt" | "liquidity" | "tick" | "idx">;
}

/** Exact-input swap of `amountIn` (token1 in when `token1In`) against the pool, state untouched. */
export function clSwap(s: ClState, amountIn: bigint, token1In: boolean): ClSwap {
  let { sqrt, liquidity, tick, idx } = s;
  let remaining = amountIn, out = 0n, crossings = 0;
  const limit = token1In ? MAX_SQRT_LIMIT : MIN_SQRT_LIMIT;
  for (let guard = 0; remaining > 0n && sqrt !== limit && guard < 10_000; guard++) {
    const k = token1In ? idx : idx - 1;
    const has = k >= 0 && k < s.ticks.length;
    // Past the last known tick of a banded map: the price may still move to the band's edge (no tick
    // is missing inside it); beyond that nothing is known, so the swap reports "not filled".
    const edge = token1In ? s.bandHi : s.bandLo;
    const banded = !has && s.complete === false;
    if (banded && (edge === undefined || (token1In ? tickToSqrtRatio(edge) <= sqrt : tickToSqrtRatio(edge) >= sqrt))) break;
    const nextTick = has ? s.ticks[k] : banded ? edge! : token1In ? MAX_TICK : MIN_TICK;
    const nextSqrt = tickToSqrtRatio(nextTick);
    const stepLimit = token1In ? (nextSqrt < limit ? nextSqrt : limit) : (nextSqrt > limit ? nextSqrt : limit);
    const r = swapStep(sqrt, liquidity, stepLimit, remaining, token1In, s.fee);
    remaining -= r.consumed;
    out += r.out;
    if (r.sqrtNext === nextSqrt) {
      sqrt = nextSqrt;
      if (!has) {
        if (banded) continue; // at the band's edge: the next round stops (unknown beyond)
        break; // the end of the price axis
      }
      crossings++;
      if (token1In) {
        liquidity += s.nets[k];
        idx++;
        tick = nextTick;
      } else {
        liquidity -= s.nets[k];
        idx--;
        tick = nextTick - 1;
      }
      if (liquidity < 0n) return { consumed: amountIn - remaining, out, full: false, crossings, after: { sqrt, liquidity: 0n, tick, idx } };
    } else {
      sqrt = r.sqrtNext;
      // tick between the bracketing initialized ticks: only `idx` matters for the next step
      break;
    }
  }
  return { consumed: amountIn - remaining, out, full: remaining === 0n, crossings, after: { sqrt, liquidity, tick, idx } };
}

/** Marginal price of a pool, output per unit input, fees included (for ranking paths: no swap). */
export function clSpot(s: ClState, token1In: boolean): number {
  const p = (Number(s.sqrt) / 2 ** 128) ** 2; // token1 per token0
  const keep = 1 - Number(s.fee) / 2 ** 128;
  return s.liquidity > 0n && p > 0 ? (token1In ? 1 / p : p) * keep : 0;
}
