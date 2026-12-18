// The quote asset's USD rate a chart is drawn at. Every past candle of an ETH / SOL / SUI-quoted
// token is converted at ONE rate, so feeding the chart the live rate rescaled the whole history on
// every poll: the market-cap chart visibly "moved" while nothing traded. The chart keeps the rate it
// opened with and takes a new one only when the market really moved (over `tol`), in one step.

/** The rate to draw at: `held` while `live` stays within `tol` of it, else `live`. */
export function chartRate(held: number, live: number, tol = 0.01): number {
  if (!(live > 0) || !Number.isFinite(live)) return held > 0 ? held : 0;
  if (!(held > 0)) return live;
  return Math.abs(live / held - 1) <= tol ? held : live;
}
