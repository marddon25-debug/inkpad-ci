// Pure BigInt mirror of TronLaunchpad's curve (contracts/tron/src/TronLaunchpad.sol):
// quoteBuy / quoteSell / _effectiveTax / _curveBuy / _curveSell, to the wei and with the same
// rounding. The market page quotes on chain (quoteBuy/quoteSell views); this mirror is for the
// launch preview (opening buy), the tests, and price/progress figures.
//
// Units: base = sun (1 TRX = 1e6 sun), token = wei (18 decimals).

export const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
export const CURVE_SUPPLY = 800_000_000n * 10n ** 18n;
/** The graduation pool's token side: TOTAL - CURVE - the platform's 1% launch allocation (owner
 *  rule 2026-10-17, TronLaunchpad.platformSupplyBps). A launch stamped below 1% burns the surplus. */
export const GRAD_LP_SUPPLY = 190_000_000n * 10n ** 18n;
/** TronLaunchpad.MAX_PLATFORM_SUPPLY_BPS: the platform's launch allocation never exceeds 1%. */
export const MAX_PLATFORM_SUPPLY_BPS = 100;
export const CURVE_VIRTUAL_TOKEN = 1_000_000_000n * 10n ** 18n;
export const SUN_PER_TRX = 1_000_000n;
export const MEME_TAX_CAP = 200;
export const UTILITY_TAX_CAP = 600;
export const MAX_LAUNCH_TAX = 3000;
export const MAX_LAUNCH_TAX_DURATION = 7 * 24 * 3600;
export const MIN_LOCK = 90 * 24 * 3600;
const TAX_STEP = 500n;

export interface CurveState {
  virtualBase: bigint;
  virtualToken: bigint;
  realBase: bigint;
  tokensSold: bigint;
  gradTarget: bigint;
  graduated: boolean;
}

export interface TaxSchedule {
  baseTaxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  /** Launch time, unix seconds (TVM block.timestamp is seconds). */
  createdAt: number;
}

export const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** A curve as it opens at `virtualBase` (sun): target 4 x virtualBase. */
export function freshCurve(virtualBase: bigint): CurveState {
  return { virtualBase, virtualToken: CURVE_VIRTUAL_TOKEN, realBase: 0n, tokensSold: 0n, gradTarget: 4n * virtualBase, graduated: false };
}

/** `_effectiveTax`: the launch tax stepping down in 5% decrements over equal time slices. */
export function effectiveTaxBps(t: TaxSchedule, nowSec: number): number {
  const b = t.baseTaxBps;
  if (t.launchTaxDuration === 0 || t.launchTaxBps <= b) return b;
  const elapsed = BigInt(Math.max(0, Math.floor(nowSec) - t.createdAt));
  const dur = BigInt(t.launchTaxDuration);
  if (elapsed >= dur) return b;
  const extra = BigInt(t.launchTaxBps - b);
  const steps = (extra + TAX_STEP - 1n) / TAX_STEP;
  const v = BigInt(t.launchTaxBps) - ((elapsed * steps) / dur) * TAX_STEP;
  return v > BigInt(b) ? Number(v) : b;
}

export interface BuyQuote {
  /** What the buyer receives (net of tax). */
  tokensOutNet: bigint;
  /** Base actually spent, fee included (< baseIn only when the buy fills the curve). */
  baseSpent: bigint;
  taxTokens: bigint;
  /** Gross tokens off the curve. */
  tokensOut: bigint;
  /** Base the curve consumed (after fee). */
  usedIn: bigint;
  fee: bigint;
  /** Base handed back (unused + its share of the fee). */
  refund: bigint;
  /** This buy makes the curve graduate. */
  graduates: boolean;
  next: CurveState;
}

/** `quoteBuy` / `_buyTo` at tax `taxBps` (the opening bundle passes the BASE tax). */
export function quoteBuy(s: CurveState, baseIn: bigint, tradeFeeBps: number, taxBps: number): BuyQuote {
  if (s.graduated) throw new Error("NotCurve");
  if (baseIn <= 0n) throw new Error("Zero");
  const feeBps = BigInt(tradeFeeBps);
  let fee = (baseIn * feeBps) / 10000n;
  const effIn = baseIn - fee;
  const k = s.virtualBase * s.virtualToken;
  let newVBase = s.virtualBase + effIn;
  let tokensOut = s.virtualToken - k / newVBase;
  const remaining = CURVE_SUPPLY - s.tokensSold;
  if (tokensOut > remaining) {
    tokensOut = remaining;
    newVBase = ceilDiv(k, s.virtualToken - remaining);
  }
  const usedIn = newVBase - s.virtualBase;
  let refund = 0n;
  if (usedIn < effIn) {
    const unused = effIn - usedIn;
    let refundFee = feeBps === 0n ? 0n : (unused * feeBps) / (10000n - feeBps);
    if (refundFee > fee) refundFee = fee;
    fee -= refundFee;
    refund = unused + refundFee;
  }
  const taxTokens = (tokensOut * BigInt(taxBps)) / 10000n;
  const next: CurveState = {
    ...s,
    virtualBase: newVBase,
    virtualToken: s.virtualToken - tokensOut,
    realBase: s.realBase + usedIn,
    tokensSold: s.tokensSold + tokensOut,
  };
  const graduates = next.realBase >= s.gradTarget || next.tokensSold >= CURVE_SUPPLY;
  return { tokensOutNet: tokensOut - taxTokens, baseSpent: usedIn + fee, taxTokens, tokensOut, usedIn, fee, refund, graduates, next: { ...next, graduated: graduates } };
}

export interface SellQuote {
  baseOut: bigint;
  grossOut: bigint;
  fee: bigint;
  tax: bigint;
  next: CurveState;
}

/** `quoteSell` / `_sell`. */
export function quoteSell(s: CurveState, tokensIn: bigint, tradeFeeBps: number, taxBps: number): SellQuote {
  if (s.graduated) throw new Error("NotCurve");
  if (tokensIn <= 0n) throw new Error("Zero");
  const k = s.virtualBase * s.virtualToken;
  const newVToken = s.virtualToken + tokensIn;
  let newVBase = ceilDiv(k, newVToken);
  let grossOut = s.virtualBase - newVBase;
  if (grossOut > s.realBase) {
    grossOut = s.realBase;
    newVBase = s.virtualBase - grossOut;
  }
  const fee = (grossOut * BigInt(tradeFeeBps)) / 10000n;
  const tax = (grossOut * BigInt(taxBps)) / 10000n;
  return {
    baseOut: grossOut - fee - tax, grossOut, fee, tax,
    next: { ...s, virtualToken: newVToken, virtualBase: newVBase, realBase: s.realBase - grossOut, tokensSold: s.tokensSold - tokensIn },
  };
}

/** realBase / gradTarget in bps (0..10000). */
export function progressBps(s: Pick<CurveState, "realBase" | "gradTarget" | "graduated">): number {
  if (s.graduated) return 10000;
  if (s.gradTarget <= 0n) return 0;
  const b = (s.realBase * 10000n) / s.gradTarget;
  return Number(b > 10000n ? 10000n : b);
}

/** Spot price, TRX per whole token: virtualBase (sun) / virtualToken (wei). */
export function priceTrx(virtualBase: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return (Number(virtualBase) / 1e6) / (Number(virtualToken) / 1e18);
}

/** Fully diluted market cap in TRX (1e9 supply). */
export function mcapTrx(virtualBase: bigint, virtualToken: bigint): number {
  return priceTrx(virtualBase, virtualToken) * Number(TOTAL_SUPPLY / 10n ** 18n);
}

/** The curve's opening virtual base, from its live state: virtualBase - realBase is invariant. */
export const openingVirtualBase = (s: Pick<CurveState, "virtualBase" | "realBase">) => s.virtualBase - s.realBase;

/** x less `bps` of slippage, floored. */
export const withSlippage = (x: bigint, bps: number) => (x * BigInt(10000 - bps)) / 10000n;

/** "1.5" TRX -> sun (or any decimals). null on malformed input. */
export function parseUnits(text: string, decimals: number): bigint | null {
  const s = text.trim().replace(/,/g, "");
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  if (w.length > 40) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** sun/wei -> display string with at most `maxFrac` decimals, thousands separated. */
export function formatUnits(v: bigint, decimals: number, maxFrac = 6): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const d = 10n ** BigInt(decimals);
  const w = a / d;
  let f = (a % d).toString().padStart(decimals, "0").slice(0, Math.max(0, maxFrac)).replace(/0+$/, "");
  if (maxFrac === 0) f = "";
  return `${neg ? "-" : ""}${w.toLocaleString("en-US")}${f ? `.${f}` : ""}`;
}
