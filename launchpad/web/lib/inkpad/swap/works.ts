// Whether a test trade (tried.ts) shows that a way is good for anything: it buys, and the sale of what it bought pays. By
// itself, so that a page that only lists tokens does not load the trade engine for it. No imports.
export const works = (t: { buys: boolean; back: number | null }): boolean => t.buys && t.back !== null && t.back > 0.02;
/** A way that leaves less than this of the money is a dear one: the page says so, and offers it only when no better one is awaited. */
export const DEAR = 0.75;
