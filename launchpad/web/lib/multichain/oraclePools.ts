// Where a multi-chain token trades at its home price: its UniOraclePool on each other chain
// (contracts/src/crosschain/UniOraclePool.sol). Pure: one list, read by the token page's trade card and the price
// strip. An entry is added when the pool is deployed (owner) and seeded (creator). Starknet entries (a Cairo pool) stay
// hidden until NEXT_PUBLIC_MULTICHAIN_STARKNET=1.
import type { Address } from "viem";
import { STARKNET_DOMAIN, STARKNET_SEPOLIA_DOMAIN } from "./core";

export interface OraclePoolEntry {
  /** "pool": UniOraclePool (signed quotes). "hook": a real Uniswap v4 pool whose curve is UniOracleHook (pushed price;
   *  tradable through any v4 router). "starknet": UniOracleExtension v3 on Starknet (cairo/oracle_pool: v4's math on
   *  the home pool's pushed state; `pool` is the extension, traded through its `trade`). A chain with a hook trades
   *  through it. */
  kind?: "pool" | "hook" | "starknet";
  router?: Address; // hook: the v4 router the card swaps through
  routerKind?: "universal" | "test"; // the Universal Router (mainnets) or v4-core's PoolSwapTest (testnets without one)
  tickSpacing?: number; // hook: the pool key's tick spacing
  chainId: number; // where the pool is
  pool: Address;
  copy: Address; // the token's copy there (its Hyperlane router)
  home: number;
  homeToken: Address;
  native: string; // the gas coin the pool trades against
  fromBlock: number; // the pool's deploy block (fill history starts here)
  testnet: boolean;
  /** hook / starknet: the home address the keeper replays fills from (its replays are shown as the fills) */
  keeper?: Address;
}

/** A multi-chain token's home pool when the trade store can't find it itself (not a launch of ours, not listed): a v4
 *  pool by id. Mainnet tokens are launches of ours and need none. */
export interface HomePool { home: number; homeToken: Address; manager: Address; poolId: `0x${string}`; tokenIs0: boolean; quoteDecimals: number; fromBlock: number }
export const HOME_POOLS: readonly HomePool[] = [
  // the Arc Testnet test token's pool (crosschain/oracle-hook-testnet-v3.json; real ArcDynFeeHook, tUSDC 6 dp)
  { home: 5042002, homeToken: "0x41617d2ae099941eb23f642b40c0e146f138f19a", manager: "0x8366a39CC670B4001A1121B8F6A443A643e40951", poolId: "0x38413d898cc065b6450c716f3d885337f7d19c0866ab0a85da78af78a9980ad2", tokenIs0: true, quoteDecimals: 6, fromBlock: 69759761 },
];
export function homePoolOf(home: number, homeToken: string): HomePool | null {
  const t = homeToken.toLowerCase();
  return HOME_POOLS.find((p) => p.home === home && p.homeToken.toLowerCase() === t) ?? null;
}

/** A remote fill's chain on the home tape: its short name and explorer links. */
const REMOTE_CHAINS: Record<number, { label: string; addr: (a: string) => string; tx: (h: string) => string }> = {
  46630: { label: "Robinhood", addr: (a) => `https://explorer.testnet.chain.robinhood.com/address/${a}`, tx: (h) => `https://explorer.testnet.chain.robinhood.com/tx/${h}` },
  4663: { label: "Robinhood", addr: (a) => `https://robinhoodchain.blockscout.com/address/${a}`, tx: (h) => `https://robinhoodchain.blockscout.com/tx/${h}` },
  [STARKNET_SEPOLIA_DOMAIN]: { label: "Starknet", addr: (a) => `https://sepolia.voyager.online/contract/${a}`, tx: (h) => `https://sepolia.voyager.online/tx/${h}` },
  [STARKNET_DOMAIN]: { label: "Starknet", addr: (a) => `https://voyager.online/contract/${a}`, tx: (h) => `https://voyager.online/tx/${h}` },
};
export function remoteChain(chainId: number | undefined): { label: string; addr: (a: string) => string; tx: (h: string) => string } | null {
  return chainId == null ? null : REMOTE_CHAINS[chainId] ?? null;
}

/** The home token a copy stands for (the copy's page shows home's one chart). */
export function homeOfCopy(chainId: number, copy: string, list: readonly OraclePoolEntry[] = ORACLE_POOLS): { home: number; homeToken: Address } | null {
  const c = copy.toLowerCase().replace(/^0x0*/, "");
  const p = list.find((x) => x.chainId === chainId && x.copy.toLowerCase().replace(/^0x0*/, "") === c);
  return p ? { home: p.home, homeToken: p.homeToken } : null;
}

export const ORACLE_POOLS: readonly OraclePoolEntry[] = [
  // the testnet hub's test token (crosschain/oracle-testnet.json, pool v3, 2026-10-29)
  {
    chainId: 11155420, pool: "0x997e3b994c6580c95ae0a9462d11a9a56cf55e0d", copy: "0x76Dc2e1F27d3fc2ed710e55f94ff8385B8b286cA",
    home: 421614, homeToken: "0xedad2a2b3e5e685f5ad2fa80a210eb8ed753d9c9", native: "ETH", fromBlock: 0, testnet: true,
  },
  // the v4 hook on Robinhood Testnet with the creator's extra fee (0.5% a side on top of Arc's, half to the creator;
  // script/hook-market-deploy.mjs), moving exactly as its Arc Testnet home pool (PoolSwapTest router: no Universal
  // Router there). First: the trade card takes the first market per chain.
  {
    kind: "hook", router: "0xc4f34bcbd40a17893f99cc5d605035035a073686", routerKind: "test", tickSpacing: 60,
    chainId: 46630, pool: "0x93749C64Ea26a8E97495FfA5FC9302F64281A888", copy: "0x7d379b6f9ac0a68285a3e84dec1a14d6034fbd4f",
    home: 5042002, homeToken: "0x41617d2ae099941eb23f642b40c0e146f138f19a", native: "ETH", fromBlock: 145543753, testnet: true,
    keeper: "0x6396875cdfB0377B1f95eE3263cA68d41959a6cD",
  },
  // RETIRED (its ETH moved to the one above) v3 hook, kept so its fills stay on the chart in place of their replays
  // (crosschain/oracle-hook-testnet-v3.json)
  {
    kind: "hook", router: "0xc4f34bcbd40a17893f99cc5d605035035a073686", routerKind: "test", tickSpacing: 60,
    chainId: 46630, pool: "0x2e30617D4741361d7206cF754657E898d8FD6888", copy: "0x7d379b6f9ac0a68285a3e84dec1a14d6034fbd4f",
    home: 5042002, homeToken: "0x41617d2ae099941eb23f642b40c0e146f138f19a", native: "ETH", fromBlock: 145091897, testnet: true,
    keeper: "0x6396875cdfB0377B1f95eE3263cA68d41959a6cD",
  },
  // the same token's Starknet Sepolia market on the FINAL class (path A live), driven by the keeper (first: the trade
  // card takes the first market per chain)
  {
    kind: "starknet", chainId: STARKNET_SEPOLIA_DOMAIN, pool: "0x06d8ab2589e783f168e796b9f575a2ba596e4499a854fabcab9347332d9737ce" as Address,
    copy: "0x07996615a7781076d7c668d73dbc1414c91b8d35437bf8e85c4ff7ea8bdbf1d0" as Address,
    home: 5042002, homeToken: "0x41617d2ae099941eb23f642b40c0e146f138f19a", native: "STRK", fromBlock: 17390096, testnet: true,
    keeper: "0x6396875cdfB0377B1f95eE3263cA68d41959a6cD",
  },
  // RETIRED (paused) earlier class of the same market: kept so its fills stay on the chart in place of their replays.
  // (contracts/crosschain/oracle-hook-starknet-sepolia.json runs 1-6). Hidden unless NEXT_PUBLIC_MULTICHAIN_STARKNET=1.
  {
    kind: "starknet", chainId: STARKNET_SEPOLIA_DOMAIN, pool: "0x04c9e0b04b08f15a3275a675bd158020d96a3677bd06f55f7681491729ef7e10" as Address,
    copy: "0x00771534967f6e93b6e2163d034c2321161de1306d9b122c3a046195b932ede7" as Address,
    home: 5042002, homeToken: "0x41617d2ae099941eb23f642b40c0e146f138f19a", native: "STRK", fromBlock: 17385397, testnet: true,
    keeper: "0x6396875cdfB0377B1f95eE3263cA68d41959a6cD",
  },

];

const starknetOn = () => process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET === "1";

/** A token's oracle pools (other chains it trades on at the home price). */
/** A token's market on each other chain (one per chain: its v4 hook when it has one, else its oracle pool). */
export function oraclePoolsFor(home: number, homeToken: string, list: readonly OraclePoolEntry[] = ORACLE_POOLS): OraclePoolEntry[] {
  const t = homeToken.toLowerCase();
  const isSn = (c: number) => c === STARKNET_DOMAIN || c === STARKNET_SEPOLIA_DOMAIN;
  const all = list.filter((p) => p.home === home && p.homeToken.toLowerCase() === t && (!isSn(p.chainId) || starknetOn()));
  const byChain = new Map<number, OraclePoolEntry>();
  for (const p of all) {
    const cur = byChain.get(p.chainId);
    if (!cur || (p.kind === "hook" && cur.kind !== "hook")) byChain.set(p.chainId, p);
  }
  return [...byChain.values()];
}

/** USD per token at the home price a quote carries (its reserves in that chain's gas coin). */
export function quotePriceUsd(tokenReserve: bigint, quoteReserve: bigint, nativeUsd: number | null, decimals = 18): number | null {
  if (tokenReserve <= 0n || !nativeUsd) return null;
  return (Number(quoteReserve) / 1e18 / (Number(tokenReserve) / 10 ** decimals)) * nativeUsd;
}
