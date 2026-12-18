// WHICH CHAINS OFFER A WALLET CONNECTION (owner decision 2026-10-31: Arc, Solana and Robinhood
// Chain only, for now).
//
// ONE allowlist, NEXT_PUBLIC_WALLET_CHAINS (comma-separated chain keys, default
// see DEFAULT_WALLET_CHAINS), read by every place that builds connect or switch UI: the wallet
// sheet (networks, wallets, coverage logos, "connect another network"), the nav's connect
// button and chain menu, the wrong-network chip, every page's "Connect <network>" button and
// the silent reconnect on load. Anything not listed disappears from those; a page for another
// chain stays readable and shows WALLET_CHAINS_NOTE instead of a connect button.
//
// Entries are matched by chain FAMILY (lib/chainFamily.ts), so "arc" covers arc-mainnet and the
// Arc testnet, "robinhood" covers Robinhood Chain and its testnet, and "base" / "bsc" / "sui" /
// "starknet" / "ton" bring that chain back. Adding a chain back is one entry in the env var
// (or in DEFAULT below). Plain TS, no browser globals: the node test runner imports it.
import { familyOf, providerFamily, type Family } from "./chainFamily";
import type { Network } from "./client/wallets/core";

// Arc, Solana, Robinhood + every chain the launchpad launches on in production (fly/starkpad.build.env:
// BSC, Base, Monad, zkSync; Starknet via STARKPad). Testnet-only pads (Sui, Aptos, NEAR, Stellar, TON) stay off.
export const DEFAULT_WALLET_CHAINS = "arc,solana,robinhood,bsc,base,monad,zksync,starknet";

/** Families that are NOT EVM: each is its own wallet network (or has none here). Everything
 *  else familyOf returns is an EVM chain, reached through the one "evm" wallet connection. */
const NON_EVM: ReadonlySet<Family> = new Set<Family>(["solana", "sui", "aptos", "starknet", "near", "stellar", "tron", "ton", "bitcoin", "generic"]);

/** Display names for the note, in allowlist order. */
const NAMES: Partial<Record<Family, string>> = {
  arc: "Arc", solana: "Solana", robinhood: "Robinhood", base: "Base", bnb: "BNB Chain", ethereum: "Ethereum",
  sui: "Sui", aptos: "Aptos", starknet: "Starknet", near: "NEAR", stellar: "Stellar", tron: "Tron", ton: "TON",
  monad: "Monad", zksync: "zkSync", arbitrum: "Arbitrum", optimism: "Optimism", polygon: "Polygon", avalanche: "Avalanche", elysium: "Elysium",
};

/** The allowlisted families, parsed from a raw env value (blank or unset falls back to the default). */
export function parseWalletChains(raw: string | null | undefined): Family[] {
  const src = (raw ?? "").trim() || DEFAULT_WALLET_CHAINS;
  const out: Family[] = [];
  for (const part of src.split(",")) {
    const k = part.trim().toLowerCase();
    if (!k) continue;
    const f = familyOf(k);
    if (f !== "generic" && !out.includes(f)) out.push(f);
  }
  return out;
}

/** The allowlist this build runs with. NEXT_PUBLIC_, so the server and the browser see the same value. */
export const WALLET_CHAINS: readonly Family[] = parseWalletChains(process.env.NEXT_PUBLIC_WALLET_CHAINS);

/** May a wallet connect (or switch) to this chain key? ("arc-mainnet", "robinhood", "solana-mainnet", "sui-mainnet"…) */
export function isWalletChain(key: string | null | undefined, list: readonly Family[] = WALLET_CHAINS): boolean {
  if (!key) return false;
  return list.includes(familyOf(key));
}

/** The same question for an EVM chain id (provider networks, the wallet's own chain). */
export function isWalletChainId(chainId: number, list: readonly Family[] = WALLET_CHAINS): boolean {
  return list.includes(EXTRA_IDS[chainId] ?? providerFamily("", chainId));
}
// Ids chainFamily's provider table does not carry (it only lists mainnets LI.FI/Relay route).
const EXTRA_IDS: Record<number, Family> = { 4663: "robinhood", 46630: "robinhood", 5042002: "arc" };

/** May the wallet sheet offer this wallet network? "evm" when any allowed chain is EVM. */
export function isWalletNetwork(net: Network, list: readonly Family[] = WALLET_CHAINS): boolean {
  if (net === "evm") return list.some((f) => !NON_EVM.has(f));
  return list.includes(net as Family);
}

/** Keep only the allowed wallet networks, order kept. */
export function walletNetworksOnly<T extends Network>(nets: readonly T[], list: readonly Family[] = WALLET_CHAINS): T[] {
  return nets.filter((n) => isWalletNetwork(n, list));
}

/** "Arc, Solana and Robinhood" */
export function walletChainNames(list: readonly Family[] = WALLET_CHAINS): string {
  const names = list.map((f) => NAMES[f] ?? f.charAt(0).toUpperCase() + f.slice(1));
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The plain note a page for a non-allowed chain shows where its connect button was. */
export function walletChainsNote(list: readonly Family[] = WALLET_CHAINS): string {
  return `Wallet connection is available on ${walletChainNames(list)} for now`;
}
export const WALLET_CHAINS_NOTE = walletChainsNote();
