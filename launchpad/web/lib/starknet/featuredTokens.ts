// The tokens STARKPad promotes on Discover besides $STARKPAD (owner 2026-12-12: STARKPerps "prominently at all times,
// with marketcap and volume and price change"). A promotion, labelled as one everywhere it shows: a second Featured
// card (components/starknet/MarketGrid.tsx), and ONE pinned row tagged "Featured" above the Trending list
// (components/starknet/FeaturedSide.tsx) and the Trending strip (components/starknet/StarkpadTrendingBar.tsx). A pinned
// row never takes a rank number: the ranked list below keeps its organic order and numbering, and the token keeps its
// own organic row when it ranks. Its figures are the board's / terminal answer's, like every other card; unknown "-".
// To change what is promoted, edit FEATURED_EXTRA only. Pure, no imports: scripts/starkpad-featured-tokens.test.mjs.

export interface FeaturedPick {
  /** the Starknet token address */
  token: string;
  /** shown until the board's own figures are read */
  symbol: string; name: string; quoteSymbol: string;
}

/** The promoted tokens, in order (the cards and the pinned rows follow it). Empty = no promotion anywhere. */
export const FEATURED_EXTRA: readonly FeaturedPick[] = [
  // owner 2026-12-19: $STARKSTOCK (STARKStock, paired with $STARKPAD) pinned first, with the ecosystem tag
  { token: "0x075d2df3538c96034ad4c9b15d6912da1f271fce4ba8c16292a7f642a809ba2a", symbol: "STARKSTOCK", name: "STARKStock", quoteSymbol: "STARKPAD" },
  { token: "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd", symbol: "STARKPERPS", name: "STARKPerps", quoteSymbol: "STRK" },
];

/** Whether the promoted tokens also get their own card in Discover's Featured row (owner 2026-12-12: card removed;
 *  the pinned Trending row and the Trending strip chip stay). */
export const FEATURED_CARD = false;

/** The label every promoted surface carries. */
export const FEATURED_TAG = "Featured";

const key = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };

/** Is `token` one of the promoted tokens. */
export const isFeaturedExtra = (token: string, list: readonly FeaturedPick[] = FEATURED_EXTRA): boolean => list.some((p) => key(p.token) === key(token));

/** The promoted tokens as items, in FEATURED_EXTRA's order: the board's own item when it has one, else `stub(pick)`
 *  (every figure unknown, "-"). `items` null (not read yet): stubs. One entry per token. */
export function featuredExtras<T extends { token: string }>(items: readonly T[] | null | undefined, stub: (p: FeaturedPick) => T, list: readonly FeaturedPick[] = FEATURED_EXTRA): T[] {
  const by = new Map((items ?? []).map((i) => [key(i.token), i] as const));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const p of list) {
    const k = key(p.token);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(by.get(k) ?? stub(p));
  }
  return out;
}

/** A Trending list with the promoted rows above it: `pinned` (labelled, no rank), then `ranked` exactly as given, each
 *  with its organic rank 1..n. A promoted token that ranks keeps its own ranked row; nothing is removed or reordered. */
export function pinTrending<R extends { token: string }, P extends { token: string }>(ranked: readonly R[], pinned: readonly P[]): { pinned: P[]; ranked: { item: R; rank: number }[] } {
  const seen = new Set<string>();
  const pins = pinned.filter((p) => { const k = key(p.token); if (seen.has(k)) return false; seen.add(k); return true; });
  return { pinned: pins, ranked: ranked.map((item, n) => ({ item, rank: n + 1 })) };
}

// ── the pinned "Featured" block, every board (owner 2026-12-12: "always have starkpad and starkperps in the top and
// featured"): $STARKPAD first, then FEATURED_EXTRA, above every Trending / Top / New list on both layouts, labelled
// "Featured", never a rank number. Each token also keeps its honest place in the ranked list when it qualifies.
/** $STARKPAD (as in boardRows.ts / marketGrid.ts: this file stays import-free). */
export const STARKPAD_PIN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
/** The pinned tokens in order: $STARKPAD, then the promoted tokens. */
export const PINNED_FEATURED: readonly string[] = [STARKPAD_PIN, ...FEATURED_EXTRA.map((p) => p.token)];
export const isPinnedFeatured = (token: string): boolean => PINNED_FEATURED.some((t) => key(t) === key(token));
/** The pinned rows for a list, in PINNED_FEATURED order, taken from `items` (one each; a token missing from `items` is
 *  left out unless `stub` makes it). */
export function featuredPins<T>(items: readonly T[] | null | undefined, stub?: ((token: string) => T | null) | null, keyOf: (i: T) => string = (i) => (i as { token: string }).token): T[] {
  const by = new Map((items ?? []).map((i) => [key(keyOf(i)), i] as const));
  const out: T[] = [];
  for (const t of PINNED_FEATURED) { const i = by.get(key(t)) ?? stub?.(t) ?? null; if (i) out.push(i); }
  return out;
}

// ── "STARKs Ecosystem" (owner 2026-12-12: "for starkperps have Starks Ecosystem tag .. everywhere"): a small
// coral-outline pill wherever these tokens render. An ecosystem tag only: it never says who built the project.
export const ECOSYSTEM_TAG = "STARKs Ecosystem";
export const ECOSYSTEM_HINT = "A project in the Starknet ecosystem, listed on STARKPad. Independent project.";
export const ECOSYSTEM_TOKENS: readonly string[] = ["0x075d2df3538c96034ad4c9b15d6912da1f271fce4ba8c16292a7f642a809ba2a", "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd"];
/** The tag a token carries, or null. */
export const ecosystemTagOf = (token: string | null | undefined): string | null => (token && ECOSYSTEM_TOKENS.some((t) => key(t) === key(token)) ? ECOSYSTEM_TAG : null);
