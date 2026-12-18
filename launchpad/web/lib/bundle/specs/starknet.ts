// Starknet mainnet's bundle spec (pure). Felt addresses overlap the Move 0x…64 format, so detectChains returns both
// families for a long 0x id and the picker decides.
import { isStarknetAddress, type ChainSpec } from "@/lib/bundle/adapter";

const EXPLORER = "https://voyager.online"; // lib/starknet/constants.ts voyager()

/** 0x + 64 hex, lowercase (felts are case-insensitive; leading zeros restored). Throws on a bad address. */
export function snNormalize(a: string): string {
  const s = String(a).trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) throw new Error("not a Starknet address");
  const v = BigInt(s);
  if (v === 0n || v >= 2n ** 251n) throw new Error("not a Starknet address");
  return "0x" + v.toString(16).padStart(64, "0");
}

export const starknetSpec: ChainSpec = {
  chain: "starknet",
  family: "starknet",
  label: "Starknet",
  limits: {
    // the browser relay allows 600 reads + 240 sends a minute per visitor: ~5 calls per wallet per trade
    maxWallets: 100,
    gasSymbol: "STRK",
    quoteSymbol: "STRK",
    quoteDecimals: 18,
    sameBlockLikely: true,
    notes: [
      "Gas is paid in STRK: every wallet keeps about 1.5 STRK for its own gas (a trade costs about 0.35-0.55 STRK on mainnet; its gas limit is about twice that).",
      "Bundle wallets are smart accounts: a wallet's first trade or sweep first deploys its account, a separate transaction of about 0.1 STRK.",
      "Every wallet sends its own transaction, all fired together; Starknet blocks come every few seconds, so most land in the same block or the next.",
      "Fees are capped by each transaction's own resource bounds (estimated, plus a margin): a wallet that can't cover them is refused before anything is sent.",
      "Up to 100 wallets per run: the browser relay's per-visitor request budget, not the chain, is the limit.",
    ],
  },
  detect: (a) => isStarknetAddress(a) && (() => { try { snNormalize(a); return true; } catch { return false; } })(),
  normalize: snNormalize,
  explorerTx: (h) => `${EXPLORER}/tx/${h}`,
  explorerAddress: (a) => `${EXPLORER}/contract/${a}`,
};
