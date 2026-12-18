// Where a swap's transaction can be seen before it lands, per chain, and what UniPad can honestly say about it
// (owner 2026-11-09: anti-MEV, "sandwiches and frontrunning bots"). Pure: test-pinned in scripts/mev-route.test.mjs.
//
// A transaction the user's WALLET signs is broadcast by the wallet, through the wallet's own RPC: a web page can't
// re-route it. So on a chain with a public mempool UniPad (1) keeps the sandwich budget tight (Auto slippage) and the
// deadline short, and (2) offers a one-click "use a protected RPC in your wallet" (wallet_addEthereumChain with the
// keyless private endpoint). It never claims "MEV-protected" for a transaction it can't see go through one.
// Sequencer chains (Arc, Robinhood, Base, Arbitrum, OP, Elysium/Conduit) have no public mempool: the sequencer orders
// transactions first come, first served, so a third party can't sandwich from a mempool there. That is stated as
// "Private by default (sequencer)", not as UniPad's protection.

export type MevMode = "sequencer" | "public-protectable" | "public";

export interface MevRoute {
  mode: MevMode;
  /** the line the trade box shows */
  label: string;
  /** what it means, in a sentence */
  note: string;
  /** a keyless MEV-protected RPC the user can add to their wallet (public-mempool chains only) */
  protectedRpc?: { name: string; url: string };
}

interface ChainMev { mode: MevMode; protectedRpc?: { name: string; url: string } }

// Measured / documented keyless endpoints (no API key, free): Flashbots Protect and MEV Blocker on Ethereum,
// 48 Club's private RPC on BNB Chain. Polygon / Avalanche / Monad have public mempools and no keyless protected
// endpoint UniPad relies on: they get the tight-slippage defence only, and say so.
const CHAINS: Record<number, ChainMev> = {
  1: { mode: "public-protectable", protectedRpc: { name: "Flashbots Protect", url: "https://rpc.flashbots.net/fast" } },
  56: { mode: "public-protectable", protectedRpc: { name: "48 Club Privacy RPC", url: "https://rpc-bsc.48.club" } },
  137: { mode: "public" },
  43114: { mode: "public" },
  143: { mode: "public" }, // Monad
  // sequencer rollups / app chains: no public mempool
  5042: { mode: "sequencer" }, // Arc
  5042002: { mode: "sequencer" }, // Arc testnet
  4663: { mode: "sequencer" }, // Robinhood Chain
  8453: { mode: "sequencer" }, // Base
  42161: { mode: "sequencer" }, // Arbitrum
  10: { mode: "sequencer" }, // OP
  130: { mode: "sequencer" }, // Unichain
  57073: { mode: "sequencer" }, // Ink
  480: { mode: "sequencer" }, // World Chain
  324: { mode: "sequencer" }, // zkSync Era
  99901: { mode: "sequencer" }, // Elysium (Kinetiq, Conduit)
};

export function mevRouteFor(chainId: number): MevRoute {
  const c = CHAINS[chainId] ?? { mode: "public" as const };
  if (c.mode === "sequencer") {
    return { mode: c.mode, label: "Private by default (sequencer)", note: "This chain has no public mempool: its sequencer orders transactions as they arrive, so bots can't sandwich them from a mempool." };
  }
  if (c.mode === "public-protectable" && c.protectedRpc) {
    return {
      mode: c.mode, label: "Sandwich-limited (Auto slippage)", protectedRpc: c.protectedRpc,
      note: `This chain has a public mempool. Your slippage caps what a sandwich can take; for full protection send through ${c.protectedRpc.name} (add it to your wallet once).`,
    };
  }
  return { mode: "public", label: "Sandwich-limited (Auto slippage)", note: "This chain has a public mempool and no free protected RPC: your slippage caps what a sandwich can take, and the trade expires after 60 s." };
}

/** wallet_addEthereumChain params that point the wallet's RPC for `chainId` at its protected endpoint. */
export function protectedRpcParams(chainId: number, chain: { name: string; nativeCurrency: { name: string; symbol: string; decimals: number }; explorer?: string }): Record<string, unknown> | null {
  const r = CHAINS[chainId]?.protectedRpc;
  if (!r) return null;
  return {
    chainId: `0x${chainId.toString(16)}`,
    chainName: `${chain.name} (${r.name})`,
    nativeCurrency: chain.nativeCurrency,
    rpcUrls: [r.url],
    ...(chain.explorer ? { blockExplorerUrls: [chain.explorer] } : {}),
  };
}
