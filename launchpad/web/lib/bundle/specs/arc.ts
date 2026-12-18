// Arc mainnet's bundle spec (pure). The reference every other chain's spec follows.
import { getAddress } from "viem";
import { isEvmAddress, type ChainSpec } from "@/lib/bundle/adapter";

const EXPLORER = "https://arc.etherscan.io"; // lib/chains.ts arc-mainnet.explorer (/tx, /address)

export const arcSpec: ChainSpec = {
  chain: "arc-mainnet",
  family: "evm",
  label: "Arc",
  limits: {
    maxWallets: 300,
    perTxCap: { amount: 2n ** 24n, unit: "gas" },
    gasSymbol: "USDC",
    quoteSymbol: "USDC",
    quoteDecimals: 6,
    sameBlockLikely: true,
    notes: [
      "Gas is paid in USDC: every wallet keeps 0.05 USDC for its own gas.",
      "One transaction is capped at 2^24 gas (about 16.7M), so batched modes split at 50 wallets per transaction.",
    ],
  },
  detect: isEvmAddress,
  normalize: (a) => getAddress(a),
  explorerTx: (h) => `${EXPLORER}/tx/${h}`,
  explorerAddress: (a) => `${EXPLORER}/address/${a}`,
};
