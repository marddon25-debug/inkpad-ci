// The numbers the referral page shows a newcomer (pure, tested): what a referrer earns from the volume their
// friends trade. The page passes the real rates in (SN_SWAP_FEE_BPS, SN_REFERRAL_PCT); this file imports nothing.
/** The referrer's cut of traded volume, in basis points (fee 1% x share 20% = 0.2% = 20 bps). */
export const referralVolumeBps = (swapFeeBps: number, referralPct: number): number => (swapFeeBps * referralPct) / 100;

/** Friend counts and monthly volume per friend the sliders step through. */
export const PITCH_FRIENDS = [1, 3, 5, 10, 25, 50, 100, 250, 500, 1000] as const;
export const PITCH_VOLUME_USD = [100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000] as const;

/** Earnings in USD for `friends` wallets each trading `volumeUsd`. Bad input reads as 0. */
export function referralEarnUsd(friends: number, volumeUsd: number, bps: number): number {
  if (!(friends > 0) || !(volumeUsd > 0) || !(bps > 0) || !Number.isFinite(friends * volumeUsd)) return 0;
  return (friends * volumeUsd * bps) / 10_000;
}

/** "$1,234" under 100k, then "$123K" / "$1.2M". Whole dollars; cents under $10. */
export function pitchUsd(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "$0";
  if (n < 10) return `$${n.toFixed(2)}`;
  if (n < 100_000) return `$${Math.round(n).toLocaleString("en-US")}`;
  if (n < 1_000_000) return `$${Math.round(n / 1000)}K`;
  return `$${(n / 1_000_000).toFixed(1)}M`;
}

/** Share links. The text never names a price or promises a return. */
export function shareLinks(link: string): { x: string; telegram: string } {
  const text = "Trade Starknet tokens on STARKPad with my link";
  const u = encodeURIComponent(link), t = encodeURIComponent(text);
  return { x: `https://x.com/intent/post?text=${t}&url=${u}`, telegram: `https://t.me/share/url?url=${u}&text=${t}` };
}
