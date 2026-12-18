// Anti-snipe launch options for ArcV4LauncherAS (contracts/src/arc/v2/ArcV4LauncherAS.sol, ArcASLib.resolveOpening).
// Pure module (no app imports) so tests drive the exact params the client sends.
//
// On-chain semantics (ArcASLib.resolveOpening): when BOTH openingPremiumBps and openingWindowSecs are 0 the owner
// default applies (30% decaying to 0 over 300 s at deploy, paid to the platform); when EITHER is set, the pair is used
// as given and a 0 in the other turns the premium OFF. So a creator override that names only one of the two is
// completed here with the launcher's live default for the other — never sent half-set.

export const ARC_AS_MAX_OPENING_PREMIUM_BPS = 5_000; // 50%
export const ARC_AS_MIN_OPENING_WINDOW = 30; // seconds
export const ARC_AS_MAX_OPENING_WINDOW = 259_200; // 3 days

export interface ArcAntiSnipeInput {
  /** Opening premium override, bps (0/undefined = owner default). 0..5000. */
  openingPremiumBps?: number;
  /** Opening window override, seconds (0/undefined = owner default). 30..259200. */
  openingWindowSecs?: number;
  /** Opt-in hard floor on the opening buy, raw 6-dp USDC (0/undefined = off). */
  minOpeningBuyUsdc?: bigint;
}

export interface ArcAntiSnipeParams {
  openingPremiumBps: number;
  openingWindowSecs: number;
  minOpeningBuyUsdc: bigint;
  useAllowlist: boolean;
  allowlistWindowSecs: bigint;
}

/** null = OK, else a user-facing error. */
export function arcAntiSnipeError(a: ArcAntiSnipeInput | undefined): string | null {
  if (!a) return null;
  const p = a.openingPremiumBps ?? 0;
  const w = a.openingWindowSecs ?? 0;
  if (!Number.isInteger(p) || p < 0 || p > ARC_AS_MAX_OPENING_PREMIUM_BPS) return "Opening premium must be 0-50%.";
  if (!Number.isInteger(w) || w < 0 || (w !== 0 && (w < ARC_AS_MIN_OPENING_WINDOW || w > ARC_AS_MAX_OPENING_WINDOW))) {
    return `Opening window must be ${ARC_AS_MIN_OPENING_WINDOW}-${ARC_AS_MAX_OPENING_WINDOW.toLocaleString()} seconds.`;
  }
  if ((a.minOpeningBuyUsdc ?? 0n) < 0n) return "Minimum opening buy cannot be negative.";
  return null;
}

/** The 5 trailing LaunchParams fields. `defaults` = the launcher's live defaultOpeningPremiumBps/defaultOpeningWindowSecs,
 *  used to complete a half-set override. Allowlist is always off from the web (allowlist []). Throws on bad input. */
export function arcAntiSnipeParams(a: ArcAntiSnipeInput | undefined, defaults: { premiumBps: number; windowSecs: number }): ArcAntiSnipeParams {
  const err = arcAntiSnipeError(a);
  if (err) throw new Error(err);
  let p = a?.openingPremiumBps ?? 0;
  let w = a?.openingWindowSecs ?? 0;
  if (p !== 0 || w !== 0) {
    if (p === 0) p = defaults.premiumBps;
    if (w === 0) w = defaults.windowSecs;
    // A default of 0 (owner turned it off) completing an override would silently disable it: refuse instead.
    if (p === 0 || w === 0) throw new Error("Set both the opening premium and the window (the platform default is off).");
  }
  return { openingPremiumBps: p, openingWindowSecs: w, minOpeningBuyUsdc: a?.minOpeningBuyUsdc ?? 0n, useAllowlist: false, allowlistWindowSecs: 0n };
}

/** A bundle's per-recipient tokens out, split pro-rata by USDC exactly as the launcher disperses (last absorbs dust). */
export function arcAsBundleShares(usdcAmounts: readonly bigint[], totalTokensOut: bigint): bigint[] {
  const sum = usdcAmounts.reduce((x, y) => x + y, 0n);
  if (sum === 0n) return usdcAmounts.map(() => 0n);
  let given = 0n;
  return usdcAmounts.map((u, i) => {
    if (i === usdcAmounts.length - 1) return totalTokensOut - given;
    const s = (totalTokensOut * u) / sum;
    given += s;
    return s;
  });
}
