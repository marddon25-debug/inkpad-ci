// What a wallet's network coverage looks like as chain logos. The support table itself is pure
// (core.ts CATALOG); this half knows which EVM chains THIS app serves - the launchpad chains
// first (lib/chains.ts), then every EVM mainnet the bridge can send from (lib/assets.ts
// SOURCE_CHAINS, the list lib/wagmi.ts registers with the wallet) - so "MetaMask" reads as
// Arc, Robinhood, BNB, Base, Monad, zkSync, Ethereum, Arbitrum… and not as "ETH".
import { CHAINS } from "@/lib/chains";
import { SOURCE_CHAINS } from "@/lib/assets";
import { isWalletChainId, isWalletNetwork } from "@/lib/walletChains";
import { evmChainsFor, NETWORK_META, NETWORKS, walletNetworks, type Network } from "./core";

export interface CoverageLogo {
  /** React key + ChainLogo key. */
  key: string;
  label: string;
  /** For provider-keyed logos (EVM chains outside the launchpad list). */
  chainId?: number;
  provider?: boolean;
}

// The majors first after the launchpad chains: the logos a visitor recognises.
const MAJORS = [1, 42161, 10, 137, 43114, 56, 8453, 59144, 534352, 130, 57073, 480, 999, 9745, 5000, 80094, 146, 324, 143, 4663, 5042];

/** Every EVM chain the app serves, launchpad chains first. */
export const APP_EVM_CHAINS: readonly { id: number; name: string; logoKey: string; provider: boolean }[] = (() => {
  const out: { id: number; name: string; logoKey: string; provider: boolean }[] = [];
  const seen = new Set<number>();
  const add = (id: number, name: string, logoKey: string, provider: boolean) => {
    if (!Number.isFinite(id) || id <= 0 || seen.has(id)) return;
    seen.add(id);
    out.push({ id, name, logoKey, provider });
  };
  for (const c of CHAINS) if (c.kind !== "move" && c.mainnet) add(c.chainId, c.label, c.key, false);
  const src = new Map(SOURCE_CHAINS.map((c) => [c.id, c]));
  for (const id of MAJORS) { const c = src.get(id); if (c) add(c.id, c.name, `relay:${c.id}`, true); }
  for (const c of SOURCE_CHAINS) add(c.id, c.name, `relay:${c.id}`, true);
  // Only the EVM chains the wallet allowlist offers (lib/walletChains.ts).
  return out.filter((c) => isWalletChainId(c.id));
})();
export const APP_EVM_CHAIN_IDS: readonly number[] = APP_EVM_CHAINS.map((c) => c.id);

/** The logos for a wallet: its EVM chains (expanded), then each other network it covers. */
export function coverageLogos(brand: string, detected: readonly Network[], only?: Network | null): CoverageLogo[] {
  const nets = walletNetworks(brand, detected, only);
  const out: CoverageLogo[] = [];
  for (const n of NETWORKS) {
    if (!nets.includes(n) || !isWalletNetwork(n)) continue;
    if (n === "evm") {
      const ids = new Set(evmChainsFor(brand, APP_EVM_CHAIN_IDS));
      for (const c of APP_EVM_CHAINS) if (ids.has(c.id)) out.push({ key: c.logoKey, label: c.name, ...(c.provider ? { chainId: c.id, provider: true } : {}) });
    } else {
      out.push({ key: NETWORK_META[n].logoKey, label: NETWORK_META[n].label });
    }
  }
  return out;
}

/** "EVM · 67 chains" / "EVM · Ethereum, Base, Polygon, Monad" for the network picker. */
export function evmSummary(brand: string): { count: number; names: string[] } {
  const ids = new Set(evmChainsFor(brand, APP_EVM_CHAIN_IDS));
  const names = APP_EVM_CHAINS.filter((c) => ids.has(c.id)).map((c) => c.name);
  return { count: names.length, names };
}
