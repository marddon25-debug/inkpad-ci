/**
 * The owner's featured tokens ($STARKPAD) are STARKPad's own: no other launchpad's name, tag, link or source label
 * ever travels with them (owner 2026-12-06: "don't show anything named Launchy anywhere related to STARKPad, except
 * their tokens"). Their market numbers are kept. Other launchpads' tokens keep their source tag. No imports: tests
 * load this file directly.
 */
export const STARKPAD_TOKEN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";

const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return a.toLowerCase() === b.toLowerCase(); } };
export const isFeaturedToken = (token: string, featured: readonly string[]) => featured.some((f) => same(f, token));

/** A featured token's entry with the other pad's fields replaced by STARKPad's own: source "featured", our terminal
 *  page as its url, and any other pad's name stripped out of its text fields. Anything else passes through. */
export function scrubFeatured<T extends { token: string; source?: string; url?: string; name: string; symbol: string }>(t: T, featured: readonly string[]): T {
  if (!isFeaturedToken(t.token, featured)) return t;
  const clean = (s: string) => s.replace(/stark\s*launchy|launchy/gi, "").replace(/\s{2,}/g, " ").trim();
  return { ...t, source: "featured", url: `/terminal/${t.token}?chain=starknet`, name: clean(t.name) || "STARKPad", symbol: clean(t.symbol) || "STARKPAD" };
}
