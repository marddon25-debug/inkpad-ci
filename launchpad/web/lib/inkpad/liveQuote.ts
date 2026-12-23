// The figure in the trade box while an amount stands in it, and the floor a trade is signed with.
//
// The shared panel prices an amount once, when it is typed. On INK it is priced again every few seconds: "You get" follows
// the market, and Auto slippage, which measures how far one amount's price moved between two readings, has two to compare.
// Without a second reading it stays at its tightest, and trades in a busy launch fail that should have gone through.

/** The next reading of the same amount, this long after the last answer. */
export const LAP_MS = 5_000;
/** A reading without an answer holds the next one back this long, then it is given up. */
export const STUCK_MS = 15_000;
/** Readings that fail leave the last figure up this long; then the box says that it cannot price the trade. */
export const KEEP_MS = 20_000;

/** One amount's price, from one reading to the next. */
export interface Step { at: number; bps: number }
const CALM_MS = 30_000;
/** How far it moves, for Auto slippage: the widest step of the last half minute. One quiet reading in a busy minute is not a
 *  quiet market, and a step long past says nothing about now. */
export const widestStep = (steps: readonly Step[], now: number): number => steps.reduce((m, s) => (now - s.at < CALM_MS && s.bps > m ? s.bps : m), 0);

/** The trade would bring less than the least the page showed when the button was pressed. */
export class PriceMoved extends Error {
  constructor() { super("The price moved. Check the new amount and try again."); this.name = "PriceMoved"; }
}
export const isPriceMoved = (e: unknown): boolean => (e as { name?: string } | null)?.name === "PriceMoved";

/** The floor to sign with. `now`: what the trade would bring; `floor`: that less the slippage; `seen`: the least the page
 *  showed at the press. Allowances and a slow wallet can put minutes between the two. Below `seen` nothing is asked for: the
 *  page shows the new figure and the next press is for that one. */
export function heldFloor(now: bigint, floor: bigint, seen: bigint | undefined): bigint {
  if (seen === undefined || seen <= 0n) return floor;
  if (now < seen) throw new PriceMoved();
  return floor > seen ? floor : seen;
}

/** What a reading does to the figure on screen. `age`: ms since the last good one for this same amount, null without one. */
export const afterFailedReading = (age: number | null): "keep" | "say" => (age !== null && age < KEEP_MS ? "keep" : "say");
