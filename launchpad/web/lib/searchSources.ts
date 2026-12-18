// Search hits from the two sources the feed-based "ours" search could not see (2026-11-11, owner report "what's in the
// wallet doesn't reflect on the dapp": /api/search returned NOTHING for Arc UNIPAD's own address, hidden from the feed by
// lib/feedHidden.ts, nor for Volta UNIPAD on Elysium, which Dexscreener and GeckoTerminal do not index):
//   - token-info (lib/server/tokenInfo.ts): every launch on every network, hidden ones included, for an EXACT address;
//   - the ElysPad indexer (elyspad-api): any Elysium launchpad's token, by address (/api/token/<a>) or text (/api/tokens?q=).
// Pure mappers into a search hit (score and flags are added by the search itself). Unknown figures stay null, never 0.
import type { SearchHit } from "@/lib/tokenSearch";

export type RawHit = Omit<SearchHit, "score" | "flags">;
const num = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const EVM = /^0x[0-9a-fA-F]{40}$/;

/** A token-info answer (our own launch, any network) as a hit, opening its token page on its own network. */
export function hitFromTokenInfo(t: { address?: unknown; chain?: unknown; name?: unknown; symbol?: unknown; logoURI?: unknown; priceUsd?: unknown; marketCapUsd?: unknown } | null): RawHit | null {
  if (!t || typeof t.address !== "string" || !EVM.test(t.address) || typeof t.chain !== "string" || !t.chain) return null;
  return {
    chain: t.chain, address: t.address, name: String(t.name ?? ""), symbol: String(t.symbol ?? ""),
    logo: typeof t.logoURI === "string" && /^https?:\/\//.test(t.logoURI) ? t.logoURI : "",
    priceUsd: num(t.priceUsd), mcapUsd: num(t.marketCapUsd), liquidityUsd: null, vol24hUsd: null, txns24h: null,
    ours: true, href: `/token/${t.address}?chain=${t.chain}`,
  };
}

/** One elyspad-api token (list row or detail) as an Elysium hit. `ours`: launched on our Elysium pad (UniPad / ElysPad). */
export function hitFromElysium(t: { address?: unknown; name?: unknown; symbol?: unknown; priceUsd?: unknown; mcapUsd?: unknown; liqUsd?: unknown; launchpadName?: unknown; launchpad?: unknown } | null): RawHit | null {
  if (!t || typeof t.address !== "string" || !EVM.test(t.address)) return null;
  const pad = String(t.launchpadName ?? t.launchpad ?? "").toLowerCase();
  return {
    chain: "elysium-mainnet", address: t.address, name: String(t.name ?? ""), symbol: String(t.symbol ?? ""), logo: "",
    priceUsd: num(t.priceUsd), mcapUsd: num(t.mcapUsd), liquidityUsd: num(t.liqUsd), vol24hUsd: null, txns24h: null,
    ours: pad === "unipad" || pad === "elyspad", href: `/token/${t.address}?chain=elysium-mainnet`,
  };
}
