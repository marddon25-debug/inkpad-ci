// Tokens the Portfolio always checks on a network, on top of the launches from our own pads.
// The Arc explorer's API sits behind a Cloudflare challenge, so a wallet's tokens cannot be
// listed server-side; anything else a person holds is tracked by address on the Portfolio page.
export interface FeaturedToken { address: `0x${string}`; symbol: string; name: string; decimals: number }

export const FEATURED_TOKENS: Record<string, FeaturedToken[]> = {
  "arc-mainnet": [{ address: "0x7FEBA5bB54BFEbFd4F93E90716Fe241d0B07091D", symbol: "PAD", name: "PAD", decimals: 18 }],
};

/** Most tracked tokens one request may ask about (each is one or four RPC reads). */
export const MAX_TRACKED_TOKENS = 20;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** The `tokens=` query value: comma-separated addresses, deduped, capped, malformed ones dropped. */
export function parseTrackedTokens(raw: string | null): `0x${string}`[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: `0x${string}`[] = [];
  for (const a of raw.split(",")) {
    const t = a.trim();
    if (!ADDR.test(t) || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t as `0x${string}`);
    if (out.length >= MAX_TRACKED_TOKENS) break;
  }
  return out;
}
