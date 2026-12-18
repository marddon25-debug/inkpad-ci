// Exact client-side model of the Launchpad bonding curve, transcribed from
// contracts/src/Launchpad.sol (_curveBuy) and PresaleVault.sol (_baseForTokens). Used to preview
// the presale hard-cap and the per-wallet supply + market-cap a bundle of opening buys produces -
// so the numbers a creator sees before launch match what the chain will do.
//
// Every function takes an optional starting virtual base: the default curve (`launch`) opens at
// V_BASE0, a custom one (`launchCurve(p, v)`) at `v` with a 4v graduation target. Everything else
// (virtual token, curve supply, the price walk) is the same shape - see lib/curveCustom.ts.
import {
  CURVE_GRAD_MULTIPLE, CURVE_SUPPLY as SUPPLY_ON_CURVE, CURVE_VIRTUAL_TOKEN, DEFAULT_CURVE_GRAD_TARGET, DEFAULT_CURVE_VIRTUAL_BASE,
} from "@/lib/curveCustom";

export const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n; // 1e9, 18dp
export const CURVE_SUPPLY = SUPPLY_ON_CURVE; // sold along the curve
export const V_BASE0 = DEFAULT_CURVE_VIRTUAL_BASE; // CURVE_VIRTUAL_BASE (the default curve)
export const V_TOKEN0 = CURVE_VIRTUAL_TOKEN; // CURVE_VIRTUAL_TOKEN (== TOTAL_SUPPLY)
export const GRAD_BASE_TARGET = DEFAULT_CURVE_GRAD_TARGET; // the default curve graduates once this much base is collected

/** The graduation target of a curve that opened at `virtualBase` (8 ether for the default). */
export const gradTargetFor = (virtualBase: bigint = V_BASE0): bigint => virtualBase * CURVE_GRAD_MULTIPLE;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The base hard-cap a presale reserving `reservedBps` of supply implies, grossed up for the
 *  trade fee - exactly PresaleVault._baseForTokens(reservedCap). Returns wei of base. */
export function presaleHardcapWei(reservedBps: number, feeBps: number, virtualBase: bigint = V_BASE0): bigint {
  const reservedCap = (TOTAL_SUPPLY * BigInt(Math.round(reservedBps))) / 10000n;
  if (reservedCap <= 0n || reservedCap >= V_TOKEN0) return 0n;
  const k = virtualBase * V_TOKEN0;
  const newVBase = ceilDiv(k, V_TOKEN0 - reservedCap);
  const effIn = newVBase - virtualBase;
  return feeBps <= 0 ? effIn : (effIn * 10000n) / (10000n - BigInt(feeBps));
}

/** One curve buy: `effIn` (base already net of fee) against reserves (vBase, vToken). Returns
 *  tokensOut and the new reserves. Mirrors Launchpad._curveBuy, incl. the CURVE_SUPPLY cap. */
export function curveBuy(effIn: bigint, vBase: bigint, vToken: bigint, soldSoFar: bigint): { tokensOut: bigint; vBase: bigint; vToken: bigint } {
  const k = vBase * vToken;
  const newVBase = vBase + effIn;
  let tokensOut = vToken - k / newVBase;
  // The curve can only ever sell CURVE_SUPPLY; a buy that would cross it is capped (the pad then
  // graduates). Keeps the estimate honest for a bundle large enough to fill the curve.
  const room = CURVE_SUPPLY > soldSoFar ? CURVE_SUPPLY - soldSoFar : 0n;
  if (tokensOut > room) tokensOut = room;
  return { tokensOut, vBase: newVBase, vToken: vToken - tokensOut };
}

export interface BundleLeg {
  baseWei: bigint;
  tokensOut: bigint; // net of the creator buy tax
  pctOfSupply: number; // of TOTAL_SUPPLY
}
export interface BundleSim {
  legs: BundleLeg[];
  totalBaseWei: bigint;
  totalTokens: bigint;
  totalPctOfSupply: number;
  /** price in base/token before and after the whole bundle */
  startPriceWei: bigint;
  endPriceWei: bigint;
  /** market cap = price * TOTAL_SUPPLY, in base wei, before and after */
  startMcapWei: bigint;
  endMcapWei: bigint;
  filledCurve: boolean; // the bundle bought the entire curve supply (would graduate)
}

/**
 * Simulate a sequence of opening buys on the curve, in order. Each leg's `baseWei` is the gross
 * base that wallet spends; `feeBps` (trade fee) and `taxBps` (creator buy tax) are applied exactly
 * as the contract does. Later legs pay a HIGHER curve price (the reserves move each buy), so the
 * per-wallet token estimate and the resulting market cap reflect the real price-walk, not a flat
 * opening price.
 */
export function simulateBundle(baseWeiPerWallet: bigint[], feeBps: number, taxBps: number, virtualBase: bigint = V_BASE0): BundleSim {
  let vBase = virtualBase;
  let vToken = V_TOKEN0;
  let sold = 0n;
  const price = () => (vBase * 10n ** 18n) / vToken; // base per token, 18dp
  const startPriceWei = price();
  const legs: BundleLeg[] = [];
  let totalTokens = 0n;
  let totalBaseWei = 0n;
  let filledCurve = false;

  for (const gross of baseWeiPerWallet) {
    totalBaseWei += gross;
    if (gross <= 0n) { legs.push({ baseWei: gross, tokensOut: 0n, pctOfSupply: 0 }); continue; }
    const fee = (gross * BigInt(Math.max(0, feeBps))) / 10000n;
    const effIn = gross - fee;
    const r = curveBuy(effIn, vBase, vToken, sold);
    const tax = (r.tokensOut * BigInt(Math.max(0, taxBps))) / 10000n; // creator buy tax, token side
    const received = r.tokensOut - tax;
    vBase = r.vBase; vToken = r.vToken; sold += r.tokensOut;
    if (sold >= CURVE_SUPPLY) filledCurve = true;
    totalTokens += received;
    legs.push({ baseWei: gross, tokensOut: received, pctOfSupply: Number((received * 1_000_000n) / TOTAL_SUPPLY) / 10000 });
  }

  const endPriceWei = price();
  return {
    legs,
    totalBaseWei,
    totalTokens,
    totalPctOfSupply: Number((totalTokens * 1_000_000n) / TOTAL_SUPPLY) / 10000,
    startPriceWei,
    endPriceWei,
    startMcapWei: (startPriceWei * TOTAL_SUPPLY) / 10n ** 18n,
    endMcapWei: (endPriceWei * TOTAL_SUPPLY) / 10n ** 18n,
    filledCurve,
  };
}
