// THE EVM PAD'S CUSTOM CURVE (`Launchpad.launchCurve`), and the default curve it generalises.
//
// Pure: no imports, so the server reader, the client launch path, the /dev preview and the
// node tests all load the same numbers. Mirrors contracts/src/Launchpad.sol:
//
//   default `launch`      virtual base 2 ether, graduation target 8 ether (GRAD_BASE_TARGET)
//   `launchCurve(p, v)`   virtual base v, graduation target 4v - the same shape at another scale
//   `curveOf(token)`      (v, 4v) for a curve launch on a pad that has it, (0, 0) for a V3LP
//                         launch or an unknown token
//
// A pad deployed before custom curves has no `curveOf` at all, and every curve on it is the
// default one. Which pads have it is a CONFIG fact (`Deployment.curveCustom`, written by the
// deploy rewire from the plan's `minCurveVirtualBase`); where it is absent nothing here is
// asked of the chain and everything reads the default 2 / 8.

const WAD = 10n ** 18n;

/** `CURVE_VIRTUAL_BASE`: the default curve's opening virtual base, wei of base. */
export const DEFAULT_CURVE_VIRTUAL_BASE = 2n * WAD;
/** `GRAD_BASE_TARGET`: the default curve's graduation target, wei of base. */
export const DEFAULT_CURVE_GRAD_TARGET = 8n * WAD;
/** Graduation target / opening virtual base, for every curve (default 8 : 2). */
export const CURVE_GRAD_MULTIPLE = 4n;
/** `MAX_CURVE_VIRTUAL_BASE`: a constant in the contract, 200M base units. */
export const MAX_CURVE_VIRTUAL_BASE = 200_000_000n * WAD;
/** The contract's absolute floor on any pad's `MIN_CURVE_VIRTUAL_BASE`, and the lattice step. */
export const CURVE_VBASE_STEP = 1_000_000_000n; // 1 gwei
/** `CURVE_VIRTUAL_TOKEN` (== total supply) and `CURVE_SUPPLY`, wei of token. */
export const CURVE_VIRTUAL_TOKEN = 1_000_000_000n * WAD;
export const CURVE_SUPPLY = 800_000_000n * WAD;

/** Per-chain deployment field: present ONLY on a chain whose current pad has `launchCurve`. */
export interface CurveCustomConfig {
  /** The pad's `MIN_CURVE_VIRTUAL_BASE()`, wei of base, as a decimal string. */
  minVirtualBase: string;
}

/** A curve's opening virtual base and graduation target, wei of base. */
export interface CurveParams {
  virtualBase: bigint;
  gradTarget: bigint;
  /** False when these are the default curve's numbers (a default launch, or a fallback). */
  custom: boolean;
}

export const DEFAULT_CURVE: CurveParams = Object.freeze({
  virtualBase: DEFAULT_CURVE_VIRTUAL_BASE, gradTarget: DEFAULT_CURVE_GRAD_TARGET, custom: false,
});

/** The curve a launch opened at the given virtual base (4x target), flagged custom when it is
 *  not the default 2 ether. */
export function curveAt(virtualBase: bigint): CurveParams {
  return { virtualBase, gradTarget: virtualBase * CURVE_GRAD_MULTIPLE, custom: virtualBase !== DEFAULT_CURVE_VIRTUAL_BASE };
}

/** Validate a deployment's `curveCustom` (or the deploy plan's raw `minCurveVirtualBase`
 *  string). Anything malformed or outside the contract's own constructor bounds answers
 *  undefined, which is the "pad has no custom curves" behaviour - the safe direction. */
export function parseCurveCustom(raw: unknown): CurveCustomConfig | undefined {
  const v = typeof raw === "string" ? raw : (raw as { minVirtualBase?: unknown } | null | undefined)?.minVirtualBase;
  if (typeof v !== "string" || !/^[1-9]\d{0,40}$/.test(v.trim())) return undefined;
  const n = BigInt(v.trim());
  if (n < CURVE_VBASE_STEP || n > MAX_CURVE_VIRTUAL_BASE || n % CURVE_VBASE_STEP !== 0n) return undefined;
  return { minVirtualBase: n.toString() };
}

/** The pad's custom-curve floor in wei, or null where the chain's pad has no custom curves. */
export function curveCustomMin(c: { curveCustom?: CurveCustomConfig }): bigint | null {
  const p = parseCurveCustom(c.curveCustom);
  return p ? BigInt(p.minVirtualBase) : null;
}

/** Why `virtualBase` would revert `BadVBase()` against a pad whose floor is `min`, or "" when
 *  it would not. Same three conditions the contract checks, in the same units. */
export function virtualBaseProblem(virtualBase: bigint, min: bigint, symbol = "base", decimals = 18): string {
  const show = (w: bigint) => formatWei(w, decimals);
  if (virtualBase < min) return `The starting virtual liquidity must be at least ${show(min)} ${symbol}.`;
  if (virtualBase > MAX_CURVE_VIRTUAL_BASE) return `The starting virtual liquidity can be at most ${show(MAX_CURVE_VIRTUAL_BASE)} ${symbol}.`;
  if (virtualBase % CURVE_VBASE_STEP !== 0n) return `The starting virtual liquidity must be a whole number of gwei (at most 9 decimal places of ${symbol}).`;
  return "";
}

/**
 * The curve a token launched on, from a `curveOf(token)` answer.
 *
 * `raw` is what the read returned: `[virtualBase, gradTarget]`, or undefined/null when the read
 * was never made (a pad without custom curves, a legacy pad). Falls back to the default 2 / 8
 * whenever the answer is not a real curve - (0, 0) is a V3LP launch or an unknown token, and a
 * pad that never had `curveOf` can only have opened default curves. A failed read is NOT handed
 * to this function: the callers treat a dropped read as unread, never as the default.
 */
export function resolveCurveOf(raw: unknown): CurveParams {
  if (!Array.isArray(raw) || raw.length < 2) return DEFAULT_CURVE;
  const [vb, gt] = raw as unknown[];
  if (typeof vb !== "bigint" || typeof gt !== "bigint" || vb <= 0n || gt <= 0n) return DEFAULT_CURVE;
  return { virtualBase: vb, gradTarget: gt, custom: !(vb === DEFAULT_CURVE_VIRTUAL_BASE && gt === DEFAULT_CURVE_GRAD_TARGET) };
}

/** Should the reader ask `curveOf` for this launch? Only the chain's CURRENT pad can have it,
 *  only when that pad is marked as having it, and only an un-graduated curve has a progress
 *  bar that depends on the answer. */
export function needsCurveOf(
  c: { curveCustom?: CurveCustomConfig; contracts: { launchpad: string } },
  pad: string,
  st: { mode: number; graduated: boolean },
): boolean {
  return curveCustomMin(c) !== null && st.mode === 1 && !st.graduated && pad.toLowerCase() === c.contracts.launchpad.toLowerCase();
}

/** Graduation progress in bps: `realBase / gradTarget`, capped at 100%. */
export function curveProgressBps(realBase: bigint, gradTarget: bigint): number {
  if (gradTarget <= 0n) return 0;
  const bps = (realBase * 10000n) / gradTarget;
  return Number(bps > 10000n ? 10000n : bps < 0n ? 0n : bps);
}

/** Exact decimal string of a wei amount (no float, trailing zeros trimmed). */
export function formatWei(w: bigint, decimals = 18): string {
  const neg = w < 0n;
  const a = neg ? -w : w;
  const unit = 10n ** BigInt(decimals);
  const whole = a / unit;
  const frac = (a % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toString()}${frac ? `.${frac}` : ""}`;
}

/** The read the server batches (see lib/server/read.ts). Kept here so the shape is shared. */
export const curveOfAbi = [
  {
    type: "function", name: "curveOf", stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [{ name: "virtualBase", type: "uint256" }, { name: "gradTarget", type: "uint256" }],
  },
] as const;
