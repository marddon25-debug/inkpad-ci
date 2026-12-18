// Where an INK Launcher token trades once its curve is full. Pure: the readings come from the chain (components/inkpad/
// useInkPad.ts); nothing here is a default dressed up as a reading.

/** The pad's own pool venue on Ink: a Uniswap v4 pool whose own fee is 0, with the pad's fee contract on it. */
export const INK_V4_VENUE = "Uniswap v4";

/** The venue's name for a sentence. `v4`: true = the pad's router is its v4 venue (read from the chain), false = it
 *  is not (the curve graduates to the chain's v2 exchange), null = not read yet. */
export function inkPoolVenue(v4: boolean | null, v2Name: string): string {
  if (v4 === true) return INK_V4_VENUE;
  // (some chains' exchange name already ends in "v2")
  if (v4 === false) return /\bv2$/i.test(v2Name.trim()) ? v2Name.trim() : `${v2Name} v2`;
  return "the pool";
}

/** A Uniswap pool fee (hundredths of a basis point, 1_000_000 = 100%) as a percent. "-" when it was not read. */
export function inkPoolFeeText(ppm: number | null): string {
  if (ppm === null || !Number.isFinite(ppm) || ppm < 0 || ppm > 1_000_000) return "-";
  if (ppm === 0) return "0%";
  return `${(ppm / 10_000).toFixed(4).replace(/\.?0+$/, "")}%`;
}

/** What happens to a pool's liquidity on the pad's own v4 venue, in the contract's terms: the venue holds the whole
 *  position, nobody can withdraw it for 90 days, and after that the platform (the pad's fee wallet) can withdraw ALL
 *  of it, both sides, once (`PadV4Venue.unlockLiquidity`). */
export const INK_LP_AFTER_PLATFORM = "Locked for 90 days, then the platform can withdraw all of it";

/** The token page's liquidity line on the v4 venue. `date` is the pool's own unlock date when it was read. null when
 *  the venue is not the pad's v4 venue (the caller falls back to the app's shared line). */
export function inkLockLine(p: { v4: boolean | null; onCurve: boolean; date?: string }): string | null {
  if (p.v4 !== true) return null;
  if (p.onCurve) return "Locked for 90 days when the curve graduates, then the platform can withdraw all of it";
  return p.date ? `Locked until ${p.date}, then the platform can withdraw all of it` : INK_LP_AFTER_PLATFORM;
}

/** The create page's and the facts table's line for a launch opened now. `fallback` is the shared line for a venue
 *  that is not the pad's v4 venue. */
export function inkLpAfterLine(v4: boolean | null, fallback: string | null): string | null {
  return v4 === true ? INK_LP_AFTER_PLATFORM : fallback;
}

/** The creator-tax hint: who is paid, and the platform's own share of it as the contract holds it now. The locker's
 *  owner can change that share at any time, up to half, for existing tokens too; saying only "paid to you" would hide it. */
export function inkCreatorTaxNote(platformShareBps: number | null): string {
  const now = platformShareBps === null ? "" : platformShareBps === 0 ? " (none of it now)" : ` (${platformShareBps / 100}% of it now)`;
  return `Paid to you. The platform can take a share of it${now}, at most half.`;
}
