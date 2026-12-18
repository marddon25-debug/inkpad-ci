// The chains the bulk mover (/tools) moves USDC between: Solana, Arc, and every EVM chain where Circle's CCTP V2 is
// live (lib/generated/cctpChains.ts, read from the chains themselves). Circle's Forwarding Service delivers on all of
// them (measured 2026-10-31: /v2/burn/USDC/fees/<src>/<dst>?forward=true answers a forward fee for every pair tried),
// so a receiving wallet never needs gas. Pure: no network, no browser globals.
import type { Address } from "viem";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { RPC_ALTERNATES } from "@/lib/cctp";

export type BulkFamily = "evm" | "sol";
export interface BulkChain {
  key: string;
  name: string;
  family: BulkFamily;
  /** Circle CCTP domain. */
  domain: number;
  chainId: number | null;
  /** USDC as an ERC-20 on EVM chains; null on Solana (and on chains with no USDC we vouch for). */
  usdc: Address | null;
  /** USDC's decimals on this chain (6 everywhere but BNB Chain's Binance-Peg USDC, 18). Amounts in the app are 6 dp. */
  usdcDecimals?: number;
  /** Not a Circle chain: plain transfers within this chain only. */
  localOnly?: boolean;
  rpc: string;
  explorer: string;
  /** Gas is paid in USDC (Arc): a wallet holding USDC can always send. Elsewhere it needs the native coin. */
  gasInUsdc: boolean;
  /** The native coin's symbol, for "needs X for gas" messages. */
  gasSymbol: string;
  logo: string | null;
  /** Shown in the picker: a slow or flaky public RPC. */
  note?: string;
  /** No public sequencer: a signed tx lands when posted to this inbox on the parent chain (`parent`, a key of this
   *  list) as sendL2Message(0x04 ++ raw). The visitor's EVM wallet posts (lib/client/inbox.ts). */
  inbox?: { address: Address; parent: string };
}

const LIFI_ICONS = "https://raw.githubusercontent.com/lifinance/types/main/src/assets/icons/chains";
/** Public RPCs that time out from browsers (measured 2026-10-31), swapped for one that answers with CORS. */
const RPC: Record<string, string> = { opt: "https://optimism.gateway.tenderly.co" };
const GAS: Record<string, string> = { ava: "AVAX", pol: "POL", son: "S", mon: "MON", sei: "SEI", xdc: "XDC", hyp: "HYPE", plu: "PLUME", inj: "INJ", cro: "CRO", pla: "XPL" };

export const SOLANA_CHAIN: BulkChain = {
  key: "solana", name: "Solana", family: "sol", domain: 5, chainId: null, usdc: null, rpc: "https://solana-rpc.publicnode.com",
  explorer: "https://solscan.io", gasInUsdc: false, gasSymbol: "SOL", logo: `${LIFI_ICONS}/solana.svg`,
};
export const ARC_CHAIN: BulkChain = {
  key: "arc", name: "Arc", family: "evm", domain: 26, chainId: 5042, usdc: "0x3600000000000000000000000000000000000000",
  rpc: "https://rpc.blockdaemon.mainnet.arc.io", explorer: "https://arc.etherscan.io", gasInUsdc: true, gasSymbol: "USDC", logo: null,
};
/** Popular first, then the rest of Circle's EVM chains alphabetically. */
const ORDER = ["eth", "bas", "arb", "opt", "pol", "ava", "uni"];
export const BULK_CHAINS: readonly BulkChain[] = [
  SOLANA_CHAIN,
  ARC_CHAIN,
  ...[...CCTP_SOURCE_CHAINS]
    .sort((a, b) => (ORDER.indexOf(a.key) + 1 || 99) - (ORDER.indexOf(b.key) + 1 || 99) || a.name.localeCompare(b.name))
    .map((c): BulkChain => ({
      key: c.key, name: c.name === "OP Mainnet" ? "Optimism" : c.name.replace(/ Mainnet$/, ""), family: "evm", domain: c.domain, chainId: c.id, usdc: c.usdc,
      rpc: RPC[c.key] ?? c.rpc, explorer: c.explorer, gasInUsdc: false, gasSymbol: GAS[c.key] ?? "ETH", logo: c.logoURI,
      ...(c.key === "mon" ? { note: "slow public RPC" } : {}),
    })),
];
/** Chains for sends WITHIN one chain only (no Circle bridge). Each USDC read live on 2026-10-31 at the chain id below:
 *  symbol(), decimals(), eth_chainId and a browser CORS header from the RPC. Robinhood Chain has no USDC we vouch for
 *  yet, so it sends its native ETH only. */
const lc = (key: string, name: string, chainId: number, rpc: string, explorer: string, gasSymbol: string, usdc: Address | null, usdcDecimals = 6): BulkChain =>
  ({ key, name, family: "evm", domain: -chainId, chainId, usdc, usdcDecimals, rpc, explorer, gasInUsdc: false, gasSymbol, logo: null, localOnly: true });
export const LOCAL_CHAINS: readonly BulkChain[] = [
  lc("bsc", "BNB Chain", 56, "https://bsc-rpc.publicnode.com", "https://bscscan.com", "BNB", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18),
  lc("robinhood", "Robinhood Chain", 4663, "https://rpc.mainnet.chain.robinhood.com", "https://robinhoodchain.blockscout.com", "ETH", null),
  lc("zksync", "zkSync Era", 324, "https://mainnet.era.zksync.io", "https://explorer.zksync.io", "ETH", "0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4"),
  lc("mantle", "Mantle", 5000, "https://rpc.mantle.xyz", "https://mantlescan.xyz", "MNT", "0x09Bc4E0D864854c6aFB6eB9A9cdF58aC190D0dF9"),
  lc("scroll", "Scroll", 534352, "https://rpc.scroll.io", "https://scrollscan.com", "ETH", "0x06eFdBFf2a14a7c8E15944D1F4A48F9F95F663A4"),
  lc("celo", "Celo", 42220, "https://forno.celo.org", "https://celoscan.io", "CELO", "0xcebA9300f2b948710d2653dD7B07f33A8B32118C"),
  lc("mode", "Mode", 34443, "https://mainnet.mode.network", "https://explorer.mode.network", "ETH", "0xd988097fb8612cc24eeC14542bC03424c656005f"),
  lc("bera", "Berachain", 80094, "https://rpc.berachain.com", "https://berascan.com", "BERA", "0x549943e04f40284185054145c6E4e9568C1D3241"),
  lc("abstract", "Abstract", 2741, "https://api.mainnet.abs.xyz", "https://abscan.org", "ETH", "0x84A71ccD554Cc1b02749b35d22F684CC8ec987e1"),
  // Elysium (99901): no CORS public node and no explorer, so the RPC and the tx/address view are ElysPad's (its /rpc
  // reads Elysium and delivers signed txs through the HyperEVM inbox). Coin-only: no USDC we vouch for yet.
  // in the browser, reads go first through UniPad's same-origin pinned-head proxy (/api/elysium/rpc: boxa's public node
  // sometimes answers from a backend far behind head) and then ElysPad's (lib/client/bulk.ts evmClient). Sends never use
  // either: they are posted to the HyperEVM inbox.
  { ...lc("elysium", "Elysium", 99901, "https://elyspad-api.fly.dev/rpc", "https://elyspad-api.fly.dev", "HYPE", null),
    inbox: { address: "0xce59f8b65ad41c9dae4c07a0571a39824bd92cff", parent: "hyp" }, note: "posted via HyperEVM" },
];
/** Every chain a within-one-chain send can use: the Circle chains, then the local-only ones. */
export const WITHIN_CHAINS: readonly BulkChain[] = [...BULK_CHAINS, ...LOCAL_CHAINS];
export const bulkChain = (key: string): BulkChain => {
  const c = WITHIN_CHAINS.find((x) => x.key === key);
  if (!c) throw new Error(`Unknown chain ${key}.`);
  return c;
};
/** Every browser-side RPC origin the mover may call (the /tools CSP connect-src is built from this). */
// + each chain's fallback RPCs (lib/cctp.ts RPC_ALTERNATES): reads fall back to them when the first endpoint throttles,
// and the /tools CSP blocked them, so XDC address checks failed outright when xinfin rate-limited (audit r6-tools-4)
export const BULK_RPC_ORIGINS: readonly string[] = [...new Set(WITHIN_CHAINS.flatMap((c) => [c.rpc, ...(c.chainId ? RPC_ALTERNATES[c.chainId] ?? [] : [])]).map((u) => new URL(u).origin))];
export const txLink = (c: BulkChain, tx: string) => `${c.explorer}/tx/${tx}`;
