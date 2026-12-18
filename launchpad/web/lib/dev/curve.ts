// Pro launch (/dev): what a chosen starting virtual liquidity does to a virtual-reserve curve.
// Display math only (floats): the chain prices every trade itself; these figures show the creator
// what buyers will see, real liquidity next to market cap, before anything is signed.
//
// The curve is pump.fun-shaped: price = vN / vT, a buy adds its net native to vN and takes tokens
// at constant vN * vT. The only native in the market is what buyers paid in, so when every buyer
// sells, the market is back at its start and holds (rounding aside) nothing.

export interface CurveShape {
  /** Starting virtual native reserve, whole units (e.g. SUI). */
  virtualNative: number;
  /** Virtual token reserve at the start, whole tokens. */
  virtualToken: number;
  /** Tokens sold on the curve before it graduates, whole tokens. */
  curveSupply: number;
  /** Total supply, whole tokens. */
  totalSupply: number;
  /** Trade fee in bps, taken from each buy before it reaches the curve. */
  feeBps: number;
}

/** The Sui launchpad's curve (release 2 defaults), with a chosen virtual SUI. */
export const suiCurve = (virtualNative: number): CurveShape => ({
  virtualNative, virtualToken: 1_073_000_000, curveSupply: 793_100_000, totalSupply: 1_000_000_000, feeBps: 100,
});

/** The Solana program's curve (contracts/solana/pad_launch, constants.rs): Sui's split - 793.1M
 *  on the curve, 1,073M virtual tokens - with the platform's launch share (default 0.5%) cut from
 *  both (lib/sol/padSol.ts supplySplit), at a chosen virtual SOL (floor 9 SOL, default 30), 1%
 *  default trade fee. The exact BigInt replay of its math is lib/sol/padSol.ts; this float
 *  shape is the preview. */
export const solCurve = (virtualNative: number, feeBps = 100, platformSupplyBps = 50): CurveShape => {
  const keep = (10_000 - platformSupplyBps) / 10_000;
  return { virtualNative, virtualToken: 1_073_000_000 * keep, curveSupply: 793_100_000 * keep, totalSupply: 1_000_000_000, feeBps };
};

/** The EVM pad's curve (`Launchpad.launchCurve`) at a chosen virtual base, whole base units.
 *  Virtual token = total supply = 1e9, 800M sold on the curve, so it sells out exactly when the
 *  raise reaches 4x the virtual base - the pad's graduation target (lib/curveCustom.ts). The
 *  trade fee comes off each buy before the curve, as `_buyTo` does; the pad caps it at 1%. */
export const evmCurve = (virtualNative: number, feeBps = 100): CurveShape => ({
  virtualNative, virtualToken: 1_000_000_000, curveSupply: 800_000_000, totalSupply: 1_000_000_000, feeBps,
});

/** The lowest starting virtual liquidity the platform accepts, in USD. */
export const MIN_START_LIQUIDITY_USD = 1_000;

export interface CurvePoint {
  /** USD spent by buyers in total (fee included). */
  spentUsd: number;
  /** Native in the market after these buys: the real liquidity. */
  realNative: number;
  realUsd: number;
  /** Market cap at the resulting price (price x total supply). */
  mcapUsd: number;
  /** Price multiple versus the start. */
  multiple: number;
  /** The curve sold out (graduated) at or before this spend. */
  graduated: boolean;
}

export interface CurveSummary {
  startMcapUsd: number;
  /** Net native the curve raises when it sells out, and its market cap then. */
  graduationRaiseNative: number;
  graduationRaiseUsd: number;
  graduationMcapUsd: number;
  /** Real money behind each dollar of market cap at graduation (realUsd / mcapUsd). */
  graduationBacking: number;
}

export function summary(c: CurveShape, nativeUsd: number): CurveSummary {
  const finalT = c.virtualToken - c.curveSupply;
  const raise = (c.virtualNative * c.curveSupply) / finalT;
  const finalN = c.virtualNative + raise;
  const startMcap = (c.virtualNative / c.virtualToken) * c.totalSupply * nativeUsd;
  const gradMcap = (finalN / finalT) * c.totalSupply * nativeUsd;
  return {
    startMcapUsd: startMcap,
    graduationRaiseNative: raise,
    graduationRaiseUsd: raise * nativeUsd,
    graduationMcapUsd: gradMcap,
    graduationBacking: gradMcap > 0 ? (raise * nativeUsd) / gradMcap : 0,
  };
}

/** The market after buyers spend `spentUsd` in total on a fresh curve (capped at sell-out). */
export function afterBuys(c: CurveShape, nativeUsd: number, spentUsd: number): CurvePoint {
  const finalT = c.virtualToken - c.curveSupply;
  const raiseMax = (c.virtualNative * c.curveSupply) / finalT;
  const net = (spentUsd / nativeUsd) * (1 - c.feeBps / 10_000);
  const realNative = Math.min(net, raiseMax);
  const vN = c.virtualNative + realNative;
  const vT = (c.virtualNative * c.virtualToken) / vN;
  const startPrice = c.virtualNative / c.virtualToken;
  const price = vN / vT;
  return {
    spentUsd,
    realNative,
    realUsd: realNative * nativeUsd,
    mcapUsd: price * c.totalSupply * nativeUsd,
    multiple: price / startPrice,
    graduated: net >= raiseMax,
  };
}

/** USD buyers must spend in total for the market cap to reach `mcapUsd` (Infinity past sell-out). */
export function spendToReach(c: CurveShape, nativeUsd: number, mcapUsd: number): number {
  const k = c.virtualNative * c.virtualToken;
  // price = vN / vT = vN^2 / k, and price x supply x usd = mcap.
  const vN = Math.sqrt((mcapUsd / (c.totalSupply * nativeUsd)) * k);
  const net = vN - c.virtualNative;
  if (net <= 0) return 0;
  const finalT = c.virtualToken - c.curveSupply;
  if (net > (c.virtualNative * c.curveSupply) / finalT) return Infinity;
  return (net * nativeUsd) / (1 - c.feeBps / 10_000);
}

/** Starting virtual native worth `usd`, rounded up to a whole unit. */
export const nativeForUsd = (usd: number, nativeUsd: number) => Math.ceil(usd / nativeUsd);

// ── Presets (per browser; nothing secret) ────────────────────────────────────────────────────

export interface LaunchPreset {
  name: string;
  chain: string;
  /** Starting virtual liquidity, whole native units. */
  virtualNative: number;
  antiSnipePct: number;
  antiSnipeMinutes: number;
  maxBuyPct: number;
  maxBuyMinutes: number;
  allowlist: string;
  allowlistMinutes: number;
  openingBuy: string;
  // ── Solana only (absent elsewhere; optional so older presets still load) ──
  /** How the allowlist acts: ALLOWLIST_GATE | ALLOWLIST_EXEMPT bitmask (Solana launches). */
  allowlistMode?: number;
  /** Exact starting virtual SOL in lamports, decimal string. `virtualNative` is its display value. */
  virtualSolLamports?: string;
  // ── EVM pads only (absent on a Sui preset; every one optional so older presets still load) ──
  /** Exact starting virtual base in wei, decimal string. `virtualNative` is its display value. */
  virtualBaseWei?: string;
  /** Steady creator tax, % (the anti-snipe launch tax decays to this). */
  taxPct?: number;
  /** What happens to the graduation pool's LP: locked for `lockDays`, or burned. */
  lpMode?: "lock" | "burn";
  lockDays?: number;
}

/** A Sui preset or an EVM one. The Sui tab lists presets on "sui"; the EVM tab the others. */
export const isEvmPreset = (p: LaunchPreset) => p.chain !== "sui" && p.chain !== "solana" && !isSolanaPreset(p);
/** A preset made on the Solana tab (chain "solana" or a Solana chain key such as "solana-devnet"). */
export const isSolanaPreset = (p: LaunchPreset) => p.chain === "solana" || p.chain.startsWith("solana-");

export const PRESETS_KEY = "pad:dev:presets:v1";

export function parsePresets(raw: string | null): LaunchPreset[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter((p): p is LaunchPreset =>
      !!p && typeof p.name === "string" && p.name.length > 0 && p.name.length <= 40 && typeof p.chain === "string"
      && [p.virtualNative, p.antiSnipePct, p.antiSnipeMinutes, p.maxBuyPct, p.maxBuyMinutes, p.allowlistMinutes]
        .every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)
      && typeof p.allowlist === "string" && typeof p.openingBuy === "string"
      && (p.virtualBaseWei === undefined || (typeof p.virtualBaseWei === "string" && /^\d{1,40}$/.test(p.virtualBaseWei)))
      && (p.virtualSolLamports === undefined || (typeof p.virtualSolLamports === "string" && /^\d{1,20}$/.test(p.virtualSolLamports)))
      && (p.taxPct === undefined || (typeof p.taxPct === "number" && Number.isFinite(p.taxPct) && p.taxPct >= 0))
      && (p.lpMode === undefined || p.lpMode === "lock" || p.lpMode === "burn")
      && (p.lockDays === undefined || (typeof p.lockDays === "number" && Number.isFinite(p.lockDays) && p.lockDays >= 0))).slice(0, 50);
  } catch {
    return [];
  }
}

/** Adds or replaces (by name) a preset; newest first. */
export function upsertPreset(list: LaunchPreset[], p: LaunchPreset): LaunchPreset[] {
  return [p, ...list.filter((x) => x.name !== p.name)].slice(0, 50);
}
