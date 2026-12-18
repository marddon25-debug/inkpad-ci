import "server-only";
import { bridgeOutPairs, swapListings, type SwapListing } from "./bridge";
import { relayTokens, SOLANA_LIFI_ID } from "./srcswap";
import { defaultCoins, matchCoins, type Coin } from "../../starknet/bridgeCoins";

/**
 * The coins the bridge delivers OUT of Starknet, per chain, from the providers' own lists:
 *   - Layerswap's swap listing from Starknet USDC (one signature; it swaps and delivers);
 *   - Layerswap's plain pairs (USDC -> USDC, ETH -> ETH...);
 *   - for search only: any coin Relay lists on an EVM chain, or Jupiter on Solana, marked `chained` (it arrives as
 *     that chain's USDC and is swapped there in a second signature).
 * Every pick is then quoted live (bridgeOut.planOut): a coin is never offered on its listing alone.
 */
export async function outCoinsAll(network: string): Promise<{ listing: SwapListing | null; all: Coin[] }> {
  const [list, pairs] = await Promise.all([swapListings("out", "USDC").catch(() => [] as SwapListing[]), bridgeOutPairs().catch(() => [])]);
  const listing = list.find((n) => n.network === network) ?? null;
  const all: Coin[] = [...(listing?.tokens ?? [])];
  const have = new Set(all.map((t) => t.symbol));
  for (const p of pairs) if (p.network === network && !have.has(p.dest.symbol)) { have.add(p.dest.symbol); all.push(p.dest); }
  return { listing, all };
}

/** Search one destination chain: the listed coins first, then (EVM, Solana) anything the chain's swap routers know. */
export async function searchOutCoins(network: string, type: string, chainId: string | null, q: string): Promise<Coin[]> {
  const term = q.trim().slice(0, 64);
  if (!term) return [];
  const { all } = await outCoinsAll(network);
  const listed = matchCoins(all, term);
  const known = new Set(listed.map((t) => (t.contract ?? t.symbol).toLowerCase()));
  let extra: Coin[] = [];
  if (type === "evm" && Number(chainId) > 0) {
    extra = (await relayTokens(Number(chainId), term).catch(() => []))
      .filter((t) => t.verified || /^0x[0-9a-fA-F]{40}$/.test(term))
      .map((t) => ({ symbol: t.symbol, decimals: t.decimals, contract: t.address, logo: t.logo, priceUsd: 0, chained: true }));
  } else if (type === "solana") {
    extra = await jupiterSearch(term);
  }
  return [...listed, ...extra.filter((t) => !known.has((t.contract ?? t.symbol).toLowerCase()) && !all.some((a) => a.symbol === t.symbol))].slice(0, 40);
}

/** Jupiter's token search (keyless): verified coins, or the exact mint asked for. */
async function jupiterSearch(term: string, retry = true): Promise<Coin[]> {
  try {
    const r = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(term)}`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    // One retry after a short pause on a refusal (its free tier answers 429 under bursts).
    if (!r.ok) return retry ? new Promise((res) => setTimeout(res, 1200)).then(() => jupiterSearch(term, false)) : [];
    const j = (await r.json()) as { id: string; symbol: string; decimals: number; icon?: string; usdPrice?: number; isVerified?: boolean }[];
    if (!Array.isArray(j)) return [];
    return j.filter((t) => t.isVerified || t.id === term).slice(0, 20).map((t) => ({ symbol: t.symbol, decimals: t.decimals, contract: t.id, logo: t.icon ?? "", priceUsd: Number(t.usdPrice ?? 0), chained: true }));
  } catch {
    return [];
  }
}

/** The default list for each chain (the out network list shows these; search reaches the rest). */
export function defaultsFor(all: Coin[], native: string): { tokens: Coin[]; more: number } {
  const tokens = defaultCoins(all, native);
  return { tokens, more: Math.max(0, all.length - tokens.length) };
}

/** One coin on a destination chain, by symbol (listed) or by address (searched, chained). */
export async function resolveOutCoin(network: string, type: string, chainId: string | null, key: string): Promise<Coin | null> {
  const { all } = await outCoinsAll(network);
  const bySym = all.find((t) => t.symbol === key);
  if (bySym) return bySym;
  const isAddr = /^0x[0-9a-fA-F]{40}$/.test(key) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key);
  if (!isAddr) return null;
  const listed = all.find((t) => t.contract && t.contract.toLowerCase() === key.toLowerCase());
  if (listed) return listed;
  const found = await searchOutCoins(network, type, chainId, key);
  return found.find((t) => t.contract && t.contract.toLowerCase() === key.toLowerCase()) ?? null;
}

export const SOLANA_ROUTER_ID = SOLANA_LIFI_ID;
