"use client";
// Which chains /bundle can run, and their client adapters - each loaded only when its chain is picked, so the Solana /
// Sui / Aptos / TON / Starknet SDKs never load on another chain's page.
import type { BundleAdapter } from "@/lib/bundle/adapter";
import { BUNDLE_SPECS } from "@/lib/bundle/specs";

/** The picker's chains, in display order (Arc first: its full dashboard). */
const ORDER = ["arc-mainnet", "elysium-mainnet", "robinhood", "base-mainnet", "bsc-mainnet", "monad-mainnet", "ink-mainnet", "solana", "starknet", "sui", "aptos", "ton"];
export const BUNDLE_CHAINS = ORDER.map((c) => BUNDLE_SPECS.find((s) => s.chain === c)).filter((s): s is NonNullable<typeof s> => !!s).map((s) => ({ chain: s.chain, label: s.label, family: s.family }));

export async function loadAdapter(chain: string): Promise<BundleAdapter> {
  switch (chain) {
    case "arc-mainnet": return (await import("@/lib/client/bundle/arcAdapter")).arcAdapter;
    case "solana": return (await import("@/lib/client/bundle/solanaAdapter")).solanaAdapter;
    case "starknet": return (await import("@/lib/client/bundle/starknetAdapter")).starknetAdapter;
    case "sui": return (await import("@/lib/client/bundle/suiAdapter")).suiAdapter;
    case "aptos": return (await import("@/lib/client/bundle/aptosAdapter")).aptosAdapter;
    case "ton": return (await import("@/lib/client/bundle/tonAdapter")).tonAdapter;
    case "elysium-mainnet": return (await import("@/lib/client/bundle/elysiumAdapter")).elysiumAdapter;
    default: {
      if (BUNDLE_SPECS.some((s) => s.chain === chain && s.family === "evm")) return (await import("@/lib/client/bundle/evmAdapter")).evmAdapter(chain);
      throw new Error(`Bundles on ${chain} aren't available yet.`);
    }
  }
}
