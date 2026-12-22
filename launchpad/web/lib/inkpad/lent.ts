// The figures a token's own page has just read, lent to every list on the screen (price line, board, terminal, wallet).
// The lists have a feed of their own that is up to a minute behind: after a trade the page said one market cap and the
// line above it another. Nothing here is worked out: a figure the page does not have is not lent, and one is lent for a
// minute at most, by then the lists have read it themselves. Tested in scripts/inkpad-site.test.mjs.
export interface InkLent { /** one token, in its pair coin */ price: number; /** all of them, in the pair coin */ cap: number; /** the pair coin in dollars, 0 while unread */ quoteUsd: number; changePct?: number | null; volume24hUsd?: number | null }
interface Row { address: string; priceBase: number; priceUsd: number; mcapBase: number; mcapUsd: number; stats?: unknown }

export const INK_LENT_MS = 60_000;
const lent = new Map<string, InkLent & { at: number }>();
const heard = new Set<() => void>();
let edition = 0;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function inkLend(address: string, f: InkLent, now = Date.now()): void {
  if (!(num(f.price) && f.price > 0 && num(f.cap) && f.cap > 0)) return;
  const a = address.toLowerCase(), had = lent.get(a);
  lent.set(a, { ...f, at: now });
  if (had && had.price === f.price && had.cap === f.cap && had.quoteUsd === f.quoteUsd && had.changePct === f.changePct && had.volume24hUsd === f.volume24hUsd) return;
  edition++;
  for (const tell of heard) tell();
}
export const inkLentEdition = (): number => edition;
export const onInkLent = (tell: () => void): (() => void) => { heard.add(tell); return () => { heard.delete(tell); }; };

/** The list with the lent figures in their places; the very same list when there is none for it. */
export function withInkLent<T extends Row>(rows: T[], now = Date.now()): T[] {
  let any = false;
  const out = rows.map((t) => {
    const f = lent.get(t.address.toLowerCase());
    if (!f || now - f.at > INK_LENT_MS || !(t.priceBase > 0)) return t;
    any = true;
    // (the page's own dollar rate, so the two say the same to the last digit; a list without one keeps its own)
    const rate = f.quoteUsd > 0 ? f.quoteUsd : t.priceUsd / t.priceBase, st = (t.stats ?? {}) as Record<string, unknown>;
    return {
      ...t, priceBase: f.price, priceUsd: f.price * rate, mcapBase: f.cap, mcapUsd: f.cap * rate,
      stats: { ...st, ...(num(f.changePct) ? { changePct: f.changePct } : {}), ...(num(f.volume24hUsd) ? { volume24hUsd: f.volume24hUsd } : {}) },
    };
  });
  return any ? out : rows;
}
