// Elysium's bundle spec (pure). KyberSwap doesn't route Elysium, so trades go through UniElysiumRouter (any Elysium
// venue: 11 Uniswap-v4 PoolManagers, v3 and v2 pools; lib/elysium/market.ts), each bundle wallet its own
// transaction. Gas and the quote are HYPE. Elysium has no block explorer: tx/address links open ElysPad's view.
import { getAddress } from "viem";
import { isEvmAddress, type ChainSpec } from "@/lib/bundle/adapter";

export const ELYSPAD_VIEW = "https://elyspad-api.fly.dev";
/** The bundle fee on Elysium trades, per buy and per sell (owner 2026-11-09: "need to be the cheapest" -> 1%, was 3%).
 *  A router trade pays it INSIDE the swap (UniElysiumRouter's own 1%), so no separate fee transaction; a pad-curve
 *  trade (no router) pays it as one transfer after it lands. */
export const ELYSIUM_BUNDLE_FEE_BPS = 100;

export const elysiumSpec: ChainSpec = {
  chain: "elysium-mainnet", family: "evm", label: "Elysium",
  limits: {
    maxWallets: 300, gasSymbol: "HYPE", quoteSymbol: "HYPE", quoteDecimals: 18, sameBlockLikely: true,
    notes: [
      "Buys spend HYPE and sells return HYPE; every wallet keeps a little HYPE for its own gas.",
      "Any Elysium token with a HYPE pool can be bundled: Boxa, Kleos, Elys Pump, RonsPad, Stockium and Uniswap pools.",
      "Elysium has no public sequencer: each signed transaction is delivered through its HyperEVM inbox and lands within seconds.",
    ],
  },
  detect: isEvmAddress,
  normalize: (a) => getAddress(a),
  explorerTx: (h) => `${ELYSPAD_VIEW}/tx/${h}`,
  explorerAddress: (a) => `${ELYSPAD_VIEW}/address/${a}`,
};
