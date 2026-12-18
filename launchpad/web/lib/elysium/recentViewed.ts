// Elysium token pages opened on this server, newest last (bounded): the cache warmer (lib/server/warmBoot.ts) keeps
// their proxy reads warm, so the page's 350 ms server seed finds them (2026-11-11 v441: BOXA's first 2 loads missed it).
// globalThis: the page and the warmer load this module in different bundles.
const MAX = 40;
const G = globalThis as { __elysiumRecentViewed?: Map<string, number> };
const RECENT = (G.__elysiumRecentViewed ??= new Map());

export function noteElysiumView(address: string, now = Date.now()): void {
  const a = address.toLowerCase();
  RECENT.delete(a);
  RECENT.set(a, now);
  while (RECENT.size > MAX) RECENT.delete(RECENT.keys().next().value as string);
}

/** Viewed within `withinMs`, newest first. */
export function recentElysiumViews(withinMs = 6 * 3600_000, now = Date.now()): string[] {
  return [...RECENT].filter(([, t]) => now - t < withinMs).map(([a]) => a).reverse();
}
