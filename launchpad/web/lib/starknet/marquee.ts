// The trending ticker's speed (components/starknet/StarkpadTrendingBar.tsx): one copy of the list scrolls by in
// width / MARQUEE_PX_PER_S seconds, so the chips move at the same ~50 px/s whatever the list's width (40-60 px/s asked).
// Pure: scripts/sn-trending-ticker.test.mjs.
export const MARQUEE_PX_PER_S = 50;

/** Seconds for one copy's width (px) at MARQUEE_PX_PER_S; 0 = nothing to move. Never under 8 s (a short list crawls,
 *  never races). */
export function marqueeSeconds(copyWidthPx: number, pxPerS = MARQUEE_PX_PER_S): number {
  if (!Number.isFinite(copyWidthPx) || copyWidthPx <= 0 || !(pxPerS > 0)) return 0;
  return Math.max(8, Math.round((copyWidthPx / pxPerS) * 10) / 10);
}
