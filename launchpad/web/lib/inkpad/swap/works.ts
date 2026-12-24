// Whether a test trade (tried.ts) shows that a way is good for anything: it buys, and the sale of what it bought pays. By
// itself, so that a page that only lists tokens does not load the trade engine for it. No imports.
export const works = (t: { buys: boolean; back: number | null }): boolean => t.buys && t.back !== null && t.back > 0.02;
/** A way that leaves less than this of the money is a dear one: the page says so, and offers it only when no better one is awaited. */
export const DEAR = 0.75;
/** A way that leaves less than half is not offered for a buy at all. (A pool that keeps 85% of every trade leaves 2.2%: that one was
 *  offered, and on 2026-12-24 a buy lost more than nine tenths in it.) Who holds the token can still sell through it. */
export const LEAST_BACK = 0.5;
export const fair = (t: { buys: boolean; back: number | null }): boolean => works(t) && t.back! >= LEAST_BACK;
