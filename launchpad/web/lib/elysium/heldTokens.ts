// The Elysium swap picker's list: the most traded tokens plus every token the wallet holds (pure; no "@/" imports, the
// node tests load it directly). 2026-11-11 owner: "what's in the wallet doesn't reflect on the dapp".
import { getAddress } from "viem";

type Picker = { address: `0x${string}`; symbol: string; decimals: number; name?: string; logo?: string };
type Wallet = { holdings?: { address?: string; symbol?: string; name?: string; balance?: number }[] };

/** The wallet's held ERC-20s from /api/wallet (Portfolio's walk of every token it received), as picker rows. The picker
 *  reads each one's decimals and balance itself, so 18 here is only a placeholder. */
export function heldFromWallet<T extends Picker>(d: Wallet, logo: (a: string) => string): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const h of d?.holdings ?? []) {
    if (!h?.address || !/^0x[0-9a-fA-F]{40}$/.test(h.address) || !(Number(h.balance) > 0)) continue;
    const k = h.address.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ address: getAddress(h.address), symbol: h.symbol || "?", decimals: 18, name: h.name, logo: logo(h.address) } as T);
  }
  return out;
}

/** The feed with the held tokens it lacks added after it (each address once; the picker sorts held ones to the top). */
export function mergeHeld<T extends Picker>(feed: readonly T[], held: readonly T[]): T[] {
  if (!held.length) return feed as T[];
  const have = new Set(feed.map((t) => t.address.toLowerCase()));
  const add = held.filter((t) => !have.has(t.address.toLowerCase()));
  return add.length ? [...feed, ...add] : (feed as T[]);
}
