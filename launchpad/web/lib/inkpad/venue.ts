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

/** The creator-tax hint: who is paid, and what the platform can do about it, for existing tokens too: take a share (as the
 *  contract holds it now), or name another wallet (the locker's setTaxReceiver). Saying only "paid to you" would hide it. */
export function inkCreatorTaxNote(platformShareBps: number | null): string {
  const now = platformShareBps === null ? "" : platformShareBps === 0 ? " (none of it now)" : ` (${platformShareBps / 100}% of it now)`;
  return `Paid to you. The platform can take a share of it${now}, or pay it to another wallet.`;
}
