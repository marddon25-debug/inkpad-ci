// Solana mainnet's bundle spec (pure). Client side: lib/client/bundle/solanaAdapter.ts.
import { isSolanaAddress, type ChainSpec } from "@/lib/bundle/adapter";

const EXPLORER = "https://solscan.io";

export const solanaSpec: ChainSpec = {
  chain: "solana",
  family: "svm",
  label: "Solana",
  limits: {
    maxWallets: 300,
    gasSymbol: "SOL",
    quoteSymbol: "SOL",
    quoteDecimals: 9,
    sameBlockLikely: true,
    notes: [
      "Each wallet keeps about 0.006 SOL: 0.002 SOL rent for its first token account, a 0.0005 SOL landing tip per trade and network fees.",
      "pump.fun's curve refuses a buy and a sell from the same wallet in the same slot: wait for a buy to land before selling it.",
      "Coins not on pump.fun's curve or PumpSwap trade through Jupiter, one quote per wallet, so large bundles take longer to prepare.",
      "Cashback pump.fun coins and coins priced in USDC go through Jupiter too.",
    ],
  },
  detect: isSolanaAddress,
  normalize: (a) => { const s = a.trim(); if (!isSolanaAddress(s)) throw new Error("not a Solana address"); return s; },
  explorerTx: (h) => `${EXPLORER}/tx/${h}`,
  explorerAddress: (a) => `${EXPLORER}/account/${a}`,
};
