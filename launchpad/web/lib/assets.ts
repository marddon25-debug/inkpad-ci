// ── REAL-ASSET MAINNET BRIDGE config ──
// The "bridge real assets" product: ETH / USDC / USDT / DAI / WBTC / … across EVERY EVM
// mainnet LI.FI routes. It deploys NOTHING and custodies nothing - quotes and calldata come
// from LI.FI, which aggregates already-live, audited bridges (Across, Stargate, cBridge,
// Relay, CCTP…). The user's own wallet signs and pays, so there is no platform wallet, no
// wrapped IOU minted by us, and no contract of ours in the path.
//
// Chains come from lib/generated/lifiChains.ts (generated from LI.FI, with real RPCs so a
// wallet can actually switch to them). Token ADDRESSES are never hardcoded - they're
// resolved per chain from LI.FI at runtime, so a typo on our side can't misroute funds.
import { LIFI_CHAINS, type LifiChain, type ChainType } from "@/lib/generated/lifiChains";

export type AssetChain = LifiChain;
/** Chains LI.FI has dropped since lib/generated/lifiChains.ts was generated. Measured 2026-10-28:
 *  LI.FI's /chains no longer lists them, and /tokens?chains=<id> answers a schema error ("/chains/0
 *  must be equal to one of the allowed values"), so nothing can route to or from them. Offering
 *  them put dead tiles in the bridge picker. Drop an id here when LI.FI retires a chain. */
const LIFI_RETIRED = new Set([204 /* opBNB */, 232 /* Lens */, 288 /* Boba */, 1284 /* Moonbeam */, 60808 /* BOB */, 81457 /* Blast */]);
export const ASSET_CHAINS: AssetChain[] = LIFI_CHAINS.filter((c) => !LIFI_RETIRED.has(c.id));

/** EVM chain ids that are DESTINATION-ONLY despite being tagged EVM: their shipped RPC
 *  can't be used by a wallet, so offering them as a source would fail at switchChain
 *  with an opaque error. Verified by probing every chain's RPC (eth_chainId):
 *    1337 Hyperliquid - LI.FI proxy endpoint, returns no chainId (it's the L1 exchange
 *         chain, not a wallet-connectable EVM network)
 *  Bridging TO them still works - LI.FI performs the delivery, no local RPC needed.
 *
 *  Arc (5042) was in this set because LI.FI refused to quote it (code 1011). That is no longer
 *  true and the exclusion has been removed. Re-measured 2026-09-16 with live quotes, all
 *  returning real routes: Arc->Base 99.736747 USDC via AcrossV4 in ~2 s, Arc->BSC likewise,
 *  Base->Arc via Polymer, BSC->Arc and Robinhood->Arc via AcrossV4 in ~5-6 s. Arc's own RPC is
 *  public and wallet-connectable, which is what made it delivery-only in the first place.
 *  A refusal that has been lifted is not a property of the chain, so it does not get to keep
 *  costing the product every route into and out of Arc. */
const DELIVERY_ONLY_EVM = new Set([1337]);

/** Chains we can SEND FROM: an EVM chain with a usable RPC, because the app connects an
 *  EVM wallet (wagmi). Non-EVM chains (Solana/Sui/Bitcoin) and the chains above are
 *  delivery destinations - signing on them needs a wallet/RPC the app doesn't have. */
export const SOURCE_CHAINS: AssetChain[] = ASSET_CHAINS.filter((c) => c.type === "EVM" && !DELIVERY_ONLY_EVM.has(c.id));

/** The destinations that are NOT EVM, named for the UI. They can be delivered to but not sent
 *  from, because signing on them needs a wallet this app does not connect. Derived rather than
 *  written out, so adding one to the chain list cannot leave the sentence stale. */
export const NON_EVM_DESTINATIONS: string = (() => {
  const names = ASSET_CHAINS.filter((c) => c.type !== "EVM").map((c) => c.name);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
})();

/** True when the app can sign a transaction on this chain (i.e. it can be a source). */
export const canSendFrom = (id: number): boolean => SOURCE_CHAINS.some((c) => c.id === id);

export const assetChainById = (id: number): AssetChain | undefined => ASSET_CHAINS.find((c) => c.id === id);
export const isEvmChain = (id: number): boolean => assetChainById(id)?.type === "EVM";

/** Address shape per chain family - a Solana address is base58, not 0x-hex. */
export function isValidAddressFor(type: ChainType | undefined, addr: string): boolean {
  const a = (addr || "").trim();
  switch (type) {
    case "EVM": return /^0x[0-9a-fA-F]{40}$/.test(a);
    case "SVM": return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);           // Solana base58
    case "MVM": return /^0x[0-9a-fA-F]{64}$/.test(a);                      // Sui object address
    case "UTXO": return /^(bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(a); // Bitcoin
    default: return false;
  }
}
export const addressHintFor = (type: ChainType | undefined): string =>
  type === "SVM" ? "Solana address (base58)"
  : type === "MVM" ? "Sui address (0x + 64 hex)"
  : type === "UTXO" ? "Bitcoin address (bc1… / 1… / 3…)"
  : "0x… address";

/** Chains shown first in the picker - the ones people actually bridge between. */
export const POPULAR_CHAIN_IDS = [1, 42161, 10, 8453, 137, 56, 43114, 130, 59144, 534352, 5000, 81457, 100, 250, 1101];

/** Assets pinned to the top of the asset list (everything else is searchable). */
export const MAJOR_SYMBOLS = ["ETH", "WETH", "USDC", "USDT", "DAI", "WBTC", "BNB", "POL", "MATIC", "AVAX", "LINK", "UNI", "AAVE", "ARB", "OP"];

export interface AssetToken {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  logoURI?: string;
  priceUSD?: string;
}

/** Native-asset sentinel LI.FI uses for gas tokens. */
export const NATIVE = "0x0000000000000000000000000000000000000000";
