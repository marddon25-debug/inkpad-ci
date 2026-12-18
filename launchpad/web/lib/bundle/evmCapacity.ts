// Multi-wallet bundle buys (up to 200 wallets) on the EVM pads (pad v3 / v3.1 on the 18 EVM chains,
// and Arc). The chain-specific half of lib/bundle/plan.ts: the MEASURED per-transaction gas ceiling
// of every chain, the measured gas of a bundle leg, the capacity (atLaunch / perChunk) derived from
// them, and the exact leg quotes of the bonding curve (Launchpad._buyTo / _curveBuy mirrored).
// Pure, no "@/" imports: scripts/evm-bundle.test.mjs loads it directly.
//
// HOW 200 WALLETS GO OUT ON AN EVM PAD (curve launch)
//   launch tx   Launchpad.launchAndBuy / launchCurveAndBuy: the token is created and up to 50 legs
//               (the pad's own cap, `n > 50` reverts BadSplit) buy for fresh wallets in the SAME
//               transaction. The creator is the payer: opening legs pay the BASE creator tax only
//               (never the anti-snipe launch-tax premium) and max-buy cannot be armed yet
//               (armMaxBuy needs tokensSold == 0).
//   follow-ups  LaunchBundler.bundleBuyCurveMin (pad v3.1 bundlers), `perChunk` legs each, every
//               chunk RE-QUOTED against live state right before signing, a floor per leg enforced
//               on chain, no leg skipped (a graduated curve reverts the chunk). The bundler is the
//               pad's payer: NO creator exemption, so follow-ups pay the launch's current tax incl.
//               any launch-tax premium, and the pad's max-buy applies to the chunk's TOTAL as ONE
//               buy ("maxbuy-tx", checked on chain by a reverted probe buy while a window can be
//               open). The app's 0.3% bundle fee (APP_SWAP_FEE_BPS via BUNDLE_FEE_BPS) goes to the platform.
//   V3LP        the launch buys for the creator only (launchAt); recipients come from
//               bundleBuyV3LPMin chunks (native base) or bundleBuyV3LPFrom (Arc's USDC base).
//   legacy      the LIVE pad v3 bundlers (Base, BNB Chain, Monad, Robinhood) have neither floors nor
//               the 2026-10-15 fixes: a follow-up there is one unfloored bundleBuyCurve, so those
//               chains keep today's single-bundle behaviour, capped at LEGACY_MAX_WALLETS.
//
// THE LIMIT THAT BINDS IS THE PER-TRANSACTION GAS CEILING = min(block gas limit, per-tx cap),
// measured read-only on each real chain on 2026-10-15 (eth_estimateGas of a CREATE whose init code
// burns a counted amount of gas; bundle200/evm/measure/txcap2.py): see TX_GAS_CEILING.

import type { BundleCapacity } from "./plan";
import { APP_SWAP_FEE_BPS, withAppFeeOnTop } from "../appFee";

// ── measured ceilings ───────────────────────────────────────────────────────────────────────

export interface GasCeiling {
  /** Gas one transaction may use. */
  gas: number;
  /** What binds, as measured. */
  why: string;
}

const EIP7825 = 16_777_216; // 2^24

/** Per-transaction gas ceiling per chain key, measured 2026-10-15 (see header). For chains with a
 *  huge block limit the number is the largest size the node accepted in the probe (not the limit),
 *  which is already far above anything a 200-leg bundle needs. */
export const TX_GAS_CEILING: Readonly<Record<string, GasCeiling>> = {
  "base-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 400M)" },
  "bsc-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 70M)" },
  "op-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 40M)" },
  "unichain-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 60M)" },
  "worldchain-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 280M)" },
  "ink-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 30M)" },
  "berachain-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 36M)" },
  "arc-mainnet": { gas: EIP7825, why: "EIP-7825 per-tx cap 2^24 (block 30M)" },
  "sei-mainnet": { gas: 12_500_000, why: "block gas limit 12.5M" },
  "flare-mainnet": { gas: 28_000_000, why: "block gas limit 28M" },
  "hyperevm-mainnet": { gas: 30_000_000, why: "big blocks 30M (small blocks 3M)" },
  "polygon-mainnet": { gas: 33_554_432, why: "per-tx cap 2^25 (block 160M)" },
  "plasma-mainnet": { gas: 36_000_000, why: "block gas limit 36M" },
  "robinhood": { gas: 31_000_000, why: "Arbitrum Orbit: accepted 31M, refused 33M" },
  "arbitrum-one": { gas: 31_000_000, why: "Arbitrum: accepted 31M, refused 33M" },
  "avalanche-mainnet": { gas: 41_000_000, why: "accepted 41M (block 80M)" },
  "mantle-mainnet": { gas: 41_000_000, why: "accepted 41M (block 60M)" },
  "monad-mainnet": { gas: 61_000_000, why: "accepted 61M (block 150M)" },
  "xlayer-mainnet": { gas: 61_000_000, why: "accepted 61M (block 210M)" },
  "zksync-mainnet": { gas: 80_000_000, why: "zkSync Era per-tx ceiling 80M (EraVM)" },
};

/** HyperEVM's regular blocks: a sender whose big blocks are off is held to these. */
export const HYPEREVM_SMALL_BLOCK_GAS = 3_000_000;

/** Unknown chains (testnets, a chain added later) get the tightest measured cap. */
export const DEFAULT_TX_GAS_CEILING = EIP7825;

export function txGasCeiling(chainKey: string, opts: { bigBlocks?: boolean } = {}): GasCeiling {
  if (chainKey === "hyperevm-mainnet" && opts.bigBlocks === false) {
    return { gas: HYPEREVM_SMALL_BLOCK_GAS, why: "HyperEVM small blocks 3M (big blocks off for this wallet)" };
  }
  return TX_GAS_CEILING[chainKey] ?? { gas: DEFAULT_TX_GAS_CEILING, why: "unmeasured chain: assumed 2^24" };
}

// ── measured leg gas ────────────────────────────────────────────────────────────────────────

/** Gas of one transaction shape: fixed part + per leg (a FRESH recipient, cold balance slot). */
export interface LegGas {
  base: number;
  perLeg: number;
}

export interface BundleGas {
  /** launchAndBuy / launchCurveAndBuy: the curve launch itself + each opening leg. */
  launch: LegGas;
  /** bundleBuyCurveMin: wrap + approve + the first-day max-buy probe + each leg (pad.buy + forward). */
  curveChunk: LegGas;
  /** bundleBuyV3LPMin / bundleBuyV3LPFrom: each leg is a router swap of the v3 pool. */
  v3Chunk: LegGas;
}

const g = (lb: number, ll: number, cb: number, cl: number, vb: number, vl: number): BundleGas => ({
  launch: { base: lb, perLeg: ll }, curveChunk: { base: cb, perLeg: cl }, v3Chunk: { base: vb, perLeg: vl },
});

/**
 * Measured per chain on forks with the pad v3.1 stack (rehearsal smoke `bundle()`, 2026-10-15;
 * per leg = (N-leg tx - 1-leg tx) / (N - 1), contracts/ops/pad-v3.1-2026-10-09/rehearsal-only/
 * bundle-gas.py), worst case on purpose: 2% creator tax, a 30% launch tax premium being paid, a
 * holders split (a RewardsVault created by the launch, share sync on every transfer), the
 * bundler's first-day max-buy probe on, every recipient FRESH (a cold balance slot).
 *
 * THESE ARE GAS LIMITS, NOT RECEIPT gasUsed. A bundler chunk leaves its own balances and
 * allowances back at zero (the base it wrapped, each leg's tokens, the pad/router allowance), so
 * it earns an EIP-3529 refund of up to a fifth of its gasUsed - and the refund is paid only AFTER
 * execution: the limit has to cover the gas BEFORE it. Measured on the Base fork: a 105-leg chunk
 * used 13.26M and needed a 16.87M limit (eth_estimateGas), so the first try at sizing chunks from
 * gasUsed ran out of gas. Chunk rows are gasUsed x 1.3; a launch earns no such refund (estimate =
 * gasUsed, 50 legs: 12.91M vs 12.94M), so its row is gasUsed. Rounded up (base to 50k, leg to 1k).
 * A launch without a tax split costs ~3.3M less: not counted on.
 */
export const BUNDLE_GAS_BY_CHAIN: Readonly<Record<string, BundleGas>> = {
  "arbitrum-one": g(8_700_000, 89_000, 500_000, 164_000, 400_000, 107_000),
  "avalanche-mainnet": g(8_700_000, 86_000, 500_000, 161_000, 400_000, 99_000),
  "base-mainnet": g(8_700_000, 85_000, 500_000, 160_000, 350_000, 101_000),
  "berachain-mainnet": g(8_200_000, 84_000, 500_000, 159_000, 400_000, 102_000),
  // Flare's WNat (vote-power checkpoints) makes every wrap/transfer of the base dearer
  "flare-mainnet": g(8_500_000, 105_000, 1_050_000, 194_000, 850_000, 161_000),
  "bsc-mainnet": g(9_450_000, 86_000, 500_000, 161_000, 400_000, 102_000),
  "hyperevm-mainnet": g(10_650_000, 86_000, 500_000, 160_000, 400_000, 98_000),
  "ink-mainnet": g(8_700_000, 86_000, 500_000, 161_000, 350_000, 102_000),
  "mantle-mainnet": g(6_350_000, 87_000, 500_000, 162_000, 400_000, 102_000),
  "monad-mainnet": g(8_700_000, 86_000, 500_000, 161_000, 350_000, 100_000),
  "op-mainnet": g(8_700_000, 85_000, 500_000, 160_000, 350_000, 101_000),
  "plasma-mainnet": g(10_750_000, 86_000, 500_000, 161_000, 350_000, 100_000),
  "polygon-mainnet": g(8_700_000, 86_000, 500_000, 161_000, 350_000, 101_000),
  "robinhood": g(10_750_000, 89_000, 500_000, 164_000, 400_000, 107_000),
  // Sei: the second opening leg measured 68k; planned at the other chains' 86k
  "sei-mainnet": g(8_750_000, 86_000, 500_000, 160_000, 350_000, 98_000),
  "unichain-mainnet": g(8_700_000, 86_000, 500_000, 161_000, 350_000, 101_000),
  "worldchain-mainnet": g(8_700_000, 85_000, 500_000, 160_000, 350_000, 101_000),
  "xlayer-mainnet": g(8_700_000, 86_000, 500_000, 161_000, 400_000, 101_000),
  // Arc (USDC base, V3LP only - no curve legs): launchAt measured 7.80M, and the v3 chunk is
  // bundleBuyV3LPFrom on the LIVE bundler, measured on real Arc mainnet state with eth_simulateV1
  // (Circle's USDC precompile runs there, which no anvil fork can): 281k for 1 fresh leg, 9.18M for
  // 81 -> 111.2k gasUsed per leg, x1.3 for the refund-before-limit rule above (bundle200/arc).
  "arc-mainnet": g(7_850_000, 105_000, 1_050_000, 194_000, 300_000, 145_000),
  // zkSync Era (pad v3.2 v2-levy port, EraVM): measured by the zkSync port's fork rehearsal
  // 2026-10-17 (launch 1.18M + 83k/leg, curve chunk 582k + 134k/leg). No V3LP on v3.2 there:
  // the v3 row is the worst case, unused.
  "zksync-mainnet": g(1_180_000, 83_000, 582_000, 134_000, 850_000, 161_000),
};

/** The worst over every measured chain: what an unmeasured chain is planned with. */
export const BUNDLE_GAS: BundleGas = g(10_750_000, 105_000, 1_050_000, 194_000, 850_000, 161_000);

export function bundleGas(chainKey: string): BundleGas {
  return BUNDLE_GAS_BY_CHAIN[chainKey] ?? BUNDLE_GAS;
}

/** Share of the ceiling a bundle may plan to use (15% headroom for what the measurement did not
 *  see: a longer metadata URI, a busier vault, gas-schedule drift). */
export const GAS_HEADROOM = 0.85;

/** The pad's own cap on opening legs (Launchpad._launchAndBuy: `n > 50` reverts BadSplit). */
export const PAD_OPENING_LEGS_MAX = 50;
/** One bundle never covers more wallets than this. */
export const EVM_MAX_BUNDLE_WALLETS = 200;
/** The live pad v3 bundlers (no floors, the pre-2026-10-15 bugs): today's single bundle, capped. */
export const LEGACY_MAX_WALLETS = 20;

/** Legs of shape `g` that fit `ceiling` with headroom, clamped to [0, max]. */
export function legsThatFit(ceiling: number, g: LegGas, max: number): number {
  const room = Math.floor(ceiling * GAS_HEADROOM) - g.base;
  if (room < g.perLeg) return 0;
  return Math.max(0, Math.min(max, Math.floor(room / g.perLeg)));
}

/** Gas limit to sign a transaction of `legs` legs of shape `g` with: the measured limit + 10%,
 *  never above the chain's ceiling. Monad charges the LIMIT, so it is kept tight. */
export function gasLimitFor(g: LegGas, legs: number, ceiling: number): bigint {
  const want = Math.ceil((g.base + g.perLeg * legs) * 1.1);
  return BigInt(Math.min(want, ceiling));
}

export type EvmBundleKind = "curve" | "v3lp";

export interface EvmBundleCapacity extends BundleCapacity {
  /** Most wallets this chain/bundler takes in one bundle. */
  maxWallets: number;
  /** True when follow-up chunks carry on-chain per-leg floors (pad v3.1 bundler). */
  floors: boolean;
  /** The ceiling the numbers were derived from. */
  ceiling: GasCeiling;
  /** A sentence for the UI when the chain/bundler limits the bundle. */
  note?: string;
}

/**
 * Capacity of one bundle on `chainKey`.
 * @param kind      curve (launchAndBuy legs + bundleBuyCurveMin chunks) or v3lp (chunks only)
 * @param opts.atomic    the pad has launchAndBuy (creator opening legs in the launch tx)
 * @param opts.floors    the bundler has bundleBuyCurveMin / bundleBuyV3LPMin (pad v3.1)
 * @param opts.postLaunch a bulk buy on a live token: no launch legs
 * @param opts.bigBlocks  HyperEVM: false when the sender's big blocks are off
 */
export function evmBundleCapacity(
  chainKey: string,
  kind: EvmBundleKind,
  opts: { atomic: boolean; floors: boolean; postLaunch?: boolean; bigBlocks?: boolean },
): EvmBundleCapacity {
  const ceiling = txGasCeiling(chainKey, { bigBlocks: opts.bigBlocks });
  const gas = bundleGas(chainKey);
  const launchLegs = kind === "curve" && opts.atomic && !opts.postLaunch
    ? legsThatFit(ceiling.gas, gas.launch, PAD_OPENING_LEGS_MAX)
    : 0;
  if (!opts.floors) {
    // Legacy bundler: today's behaviour - ONE bundle (atomic at launch, or one unfloored
    // bundleBuyCurve right after it), never more than LEGACY_MAX_WALLETS.
    const per = Math.min(LEGACY_MAX_WALLETS, legsThatFit(ceiling.gas, kind === "curve" ? gas.curveChunk : gas.v3Chunk, LEGACY_MAX_WALLETS));
    const atLaunch = Math.min(LEGACY_MAX_WALLETS, launchLegs);
    return {
      atLaunch,
      perChunk: atLaunch >= LEGACY_MAX_WALLETS ? Math.max(per, 1) : per,
      maxWallets: LEGACY_MAX_WALLETS,
      floors: false,
      ceiling,
      note: `This chain's current bundler has no per-wallet slippage floors, so bundles here stay at ${LEGACY_MAX_WALLETS} wallets in one transaction until its pad v3.1 bundler is live.`,
    };
  }
  const perChunk = legsThatFit(ceiling.gas, kind === "curve" ? gas.curveChunk : gas.v3Chunk, EVM_MAX_BUNDLE_WALLETS);
  return { atLaunch: launchLegs, perChunk, maxWallets: EVM_MAX_BUNDLE_WALLETS, floors: true, ceiling };
}

// ── the curve, exactly as Launchpad.sol computes it ─────────────────────────────────────────

export const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
export const CURVE_SUPPLY = 800_000_000n * 10n ** 18n;
export const CURVE_VIRTUAL_TOKEN = TOTAL_SUPPLY;

/** The live curve, from Launchpad.getLaunch (virtualBase, virtualToken, realBase) and curveOf
 *  (gradTarget). tokensSold = CURVE_VIRTUAL_TOKEN - virtualToken (every curve opens at 1e9). */
export interface EvmCurveState {
  virtualBase: bigint;
  virtualToken: bigint;
  realBase: bigint;
  gradTarget: bigint;
  graduated: boolean;
}

/** Launchpad._effectiveTax: the stepped launch tax (5% steps over the TIME window) at `now`. */
export function effectiveTaxBps(baseTaxBps: number, launchTaxBps: number, launchTaxDuration: number, createdAt: number, now: number): number {
  const b = baseTaxBps;
  if (launchTaxDuration === 0 || launchTaxBps <= b) return b;
  const elapsed = Math.max(0, now - createdAt);
  if (elapsed >= launchTaxDuration) return b;
  const extra = launchTaxBps - b;
  const steps = Math.floor((extra + 499) / 500);
  const t = launchTaxBps - Math.floor((elapsed * steps) / launchTaxDuration) * 500;
  return t > b ? t : b;
}

export interface CurveLegQuote {
  baseIn: bigint;
  /** Curve output (what the pad meters for max-buy). */
  gross: bigint;
  /** What the recipient receives (gross - creator tax - premium). */
  net: bigint;
  /** Base the curve consumed incl. the trade fee on it (< baseIn only for a clamped leg). */
  spent: bigint;
}

export interface CurveChunkQuote {
  legs: CurveLegQuote[];
  /** Index of the leg that graduates the curve, or null. A leg AFTER it would revert. */
  graduatesAt: number | null;
  totalGross: bigint;
  after: EvmCurveState;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * Quote `amounts` bought in order on the curve `s` - Launchpad._buyTo per leg: trade fee, the
 * constant-product step with the CURVE_SUPPLY clamp (and its refund), the tax on the GROSS output.
 * `taxBps` is the tax the pad charges the payer: the BASE tax for launchAndBuy's opening legs, the
 * effective (possibly elevated) tax for bundler legs. Exact to the wei.
 */
export function quoteCurveChunk(s: EvmCurveState, amounts: bigint[], tradeFeeBps: number, taxBps: number): CurveChunkQuote {
  let vB = s.virtualBase;
  let vT = s.virtualToken;
  let realBase = s.realBase;
  let graduated = s.graduated;
  let graduatesAt: number | null = null;
  let totalGross = 0n;
  const fBps = BigInt(tradeFeeBps);
  const legs: CurveLegQuote[] = amounts.map((baseIn, i) => {
    if (graduated) return { baseIn, gross: 0n, net: 0n, spent: 0n };
    let fee = (baseIn * fBps) / 10000n;
    const effIn = baseIn - fee;
    const k = vB * vT;
    let newVB = vB + effIn;
    let out = vT - k / newVB;
    const sold = CURVE_VIRTUAL_TOKEN - vT;
    const remaining = CURVE_SUPPLY - sold;
    if (out > remaining) {
      out = remaining;
      newVB = ceilDiv(k, vT - remaining);
    }
    const usedIn = newVB - vB;
    if (usedIn < effIn) {
      const unused = effIn - usedIn;
      let refundFee = fBps === 0n ? 0n : (unused * fBps) / (10000n - fBps);
      if (refundFee > fee) refundFee = fee;
      fee -= refundFee;
    }
    vB = newVB;
    vT = vT - out;
    realBase += usedIn;
    const tax = (out * BigInt(taxBps)) / 10000n;
    totalGross += out;
    if (realBase >= s.gradTarget || CURVE_VIRTUAL_TOKEN - vT >= CURVE_SUPPLY) {
      graduated = true;
      graduatesAt = i;
    }
    return { baseIn, gross: out, net: out - tax, spent: usedIn + fee };
  });
  return { legs, graduatesAt, totalGross, after: { virtualBase: vB, virtualToken: vT, realBase, gradTarget: s.gradTarget, graduated } };
}

/** The curve a launch opens with (default curve: 2 ether virtual base, target 4x). */
export function freshCurve(virtualBase = 2n * 10n ** 18n): EvmCurveState {
  return { virtualBase, virtualToken: CURVE_VIRTUAL_TOKEN, realBase: 0n, gradTarget: virtualBase * 4n, graduated: false };
}

/** Native value a bundler chunk needs: sum(amounts) + the most the fee can be (the app's fee
 *  ON TOP of the legs, exactly LaunchBundler's `total * feeBps / 10000`, so `msg.value` is never
 *  one wei short of `underpaid`). */
export function chunkValue(amounts: bigint[], feeBps: number = APP_SWAP_FEE_BPS): bigint {
  const total = amounts.reduce((a, b) => a + b, 0n);
  return withAppFeeOnTop(total, feeBps);
}

/** Why a chunk quote cannot be sent as it stands, or null. A graduating leg is fine only LAST. */
export function chunkQuoteProblem(q: CurveChunkQuote): string | null {
  if (q.graduatesAt !== null && q.graduatesAt < q.legs.length - 1) {
    return `Wallet ${q.graduatesAt + 1} of this chunk would fill the curve (it graduates), so the wallets after it cannot buy on the curve. Lower the amounts.`;
  }
  if (q.legs.some((l) => l.net <= 0n)) return "A wallet's amount is too small to buy any tokens.";
  return null;
}
