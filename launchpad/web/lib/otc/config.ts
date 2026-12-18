// UniPad OTC desk: the networks it trades on and the ones its risk analyzer reads. Pure data, no
// `server-only`, so the browser, the server and the node tests load the same table.
//
// `otc` is the escrow address from lib/otc/deployments.json (written by the deploy scripts in
// launchpad/contracts/otc and contracts/solana/uni_otc); a chain without one is risk-check only.
import deployments from "./deployments.json";

export const OTC_FEE_BPS = 50; // 0.5%, fixed in every escrow (UniOtc.feeBps / uni_otc FEE_BPS)
export const OTC_FEE_WALLET_EVM = "0xa6274c9b22C127143B201294EDdc51C344444444";
export const OTC_FEE_WALLET_SOL = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";

export interface OtcEvmChain {
  family: "evm";
  key: string;
  label: string;
  chainId: number;
  testnet: boolean;
  /** Browser + server reads. The first answers wallet_addEthereumChain too. */
  rpcUrls: string[];
  explorer: string;
  /** Blockscout base (holders API) when the chain has one. */
  blockscout?: string;
  native: { symbol: string; decimals: number };
  usdc?: { address: string; decimals: number };
  /** Verified stablecoins offered as one-tap payment choices (any other ERC-20 can be pasted). */
  stables?: Stable[];
  /** This chain's key in lib/generated/pairLogos.json (verified logos by address). */
  logoKey?: string;
  /** GoPlus / DexScreener chain ids for the market + contract-risk reads (mainnets only). */
  goplus?: string;
  dexscreener?: string;
  /** USD price of the native coin when it is pegged (Arc: USDC). */
  nativeUsd?: number;
  otc?: { address: string; block: number };
}

export interface Stable { address: string; symbol: string; decimals: number }

export interface OtcSolChain {
  family: "solana";
  key: string;
  label: string;
  testnet: boolean;
  rpcUrls: string[];
  explorerQuery: string; // appended to solscan URLs
  usdc: { address: string; decimals: number };
  stables?: Stable[];
  walletChain: string; // Wallet Standard chain id
  dexscreener?: string;
  otc?: { programId: string };
}

export type OtcChain = OtcEvmChain | OtcSolChain;

// A mainnet escrow turns the desk on only with "confirmed": true, which only the post-deploy
// verifiers write (contracts/otc/script/verify-otc.mjs, contracts/solana/uni_otc/verify-otc.sh).
type Dep = { evm: Record<string, { otc: string; block: number; confirmed?: boolean }>; solana: Record<string, { programId: string; confirmed?: boolean }> };
const D = deployments as Dep;
const usable = (testnet: boolean, d?: { confirmed?: boolean }) => !!d && (testnet || d.confirmed === true);

const evm = (c: Omit<OtcEvmChain, "family" | "otc">): OtcEvmChain => {
  const d = D.evm[c.key];
  return { family: "evm", ...c, ...(usable(c.testnet, d) ? { otc: { address: d.otc, block: d.block } } : {}) };
};
const sol = (c: Omit<OtcSolChain, "family" | "otc">): OtcSolChain => {
  const d = D.solana[c.key];
  return { family: "solana", ...c, ...(usable(c.testnet, d) ? { otc: { programId: d.programId } } : {}) };
};

export const OTC_CHAINS: OtcChain[] = [
  evm({
    key: "arc-testnet", label: "Arc Testnet", chainId: 5042002, testnet: true,
    rpcUrls: ["https://rpc.testnet.arc.network", "https://rpc.testnet.arc.io"],
    explorer: "https://testnet.arcscan.app", blockscout: "https://testnet.arcscan.app",
    native: { symbol: "USDC", decimals: 18 }, usdc: { address: "0x3600000000000000000000000000000000000000", decimals: 6 }, nativeUsd: 1,
  }),
  evm({
    key: "base-sepolia", label: "Base Sepolia", chainId: 84532, testnet: true,
    rpcUrls: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"],
    explorer: "https://sepolia.basescan.org", blockscout: "https://base-sepolia.blockscout.com",
    native: { symbol: "ETH", decimals: 18 }, usdc: { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6 },
    stables: [{ address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", symbol: "USDC", decimals: 6 }],
  }),
  sol({
    key: "solana-devnet", label: "Solana Devnet", testnet: true,
    rpcUrls: ["https://api.devnet.solana.com"], explorerQuery: "?cluster=devnet",
    usdc: { address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6 }, walletChain: "solana:devnet",
    stables: [{ address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", symbol: "USDC", decimals: 6 }],
  }),
  // ── mainnets: risk analyzer now, the desk once its escrow is deployed (see OTC_MAINNET_PLAN.md) ──
  evm({
    key: "arc", label: "Arc", chainId: 5042, testnet: false,
    rpcUrls: ["https://rpc.mainnet.arc.io", "https://rpc.blockdaemon.mainnet.arc.io", "https://arc.gateway.tenderly.co"], explorer: "https://arc.etherscan.io", blockscout: "https://explorer.arc.io",
    native: { symbol: "USDC", decimals: 18 }, usdc: { address: "0x3600000000000000000000000000000000000000", decimals: 6 }, nativeUsd: 1, logoKey: "arc-mainnet",
  }),
  evm({
    key: "base", label: "Base", chainId: 8453, testnet: false,
    rpcUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"], explorer: "https://basescan.org", blockscout: "https://base.blockscout.com",
    native: { symbol: "ETH", decimals: 18 }, usdc: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    stables: [{ address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 }, { address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", symbol: "USDT", decimals: 6 }],
    goplus: "8453", dexscreener: "base", logoKey: "base-mainnet",
  }),
  evm({
    key: "robinhood", label: "Robinhood Chain", chainId: 4663, testnet: false,
    rpcUrls: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhoodchain.blockscout.com/api/eth-rpc"], explorer: "https://robinhoodchain.blockscout.com", blockscout: "https://robinhoodchain.blockscout.com",
    native: { symbol: "ETH", decimals: 18 }, goplus: "4663", dexscreener: "robinhood", logoKey: "robinhood",
  }),
  evm({
    key: "bsc", label: "BNB Chain", chainId: 56, testnet: false,
    rpcUrls: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"], explorer: "https://bscscan.com",
    native: { symbol: "BNB", decimals: 18 }, usdc: { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18 },
    stables: [{ address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT", decimals: 18 }, { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", symbol: "USDC", decimals: 18 }],
    goplus: "56", dexscreener: "bsc", logoKey: "bsc-mainnet",
  }),
  evm({
    key: "ethereum", label: "Ethereum", chainId: 1, testnet: false,
    rpcUrls: ["https://ethereum-rpc.publicnode.com"], explorer: "https://etherscan.io", blockscout: "https://eth.blockscout.com",
    native: { symbol: "ETH", decimals: 18 }, usdc: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
    stables: [{ address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 }, { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", decimals: 6 }, { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", symbol: "DAI", decimals: 18 }],
    goplus: "1", dexscreener: "ethereum",
  }),
  evm({
    key: "arbitrum", label: "Arbitrum", chainId: 42161, testnet: false,
    rpcUrls: ["https://arb1.arbitrum.io/rpc"], explorer: "https://arbiscan.io", blockscout: "https://arbitrum.blockscout.com",
    native: { symbol: "ETH", decimals: 18 }, usdc: { address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6 },
    stables: [{ address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", symbol: "USDC", decimals: 6 }, { address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", symbol: "USDT", decimals: 6 }],
    goplus: "42161", dexscreener: "arbitrum",
  }),
  evm({
    key: "monad", label: "Monad", chainId: 143, testnet: false,
    rpcUrls: ["https://rpc.monad.xyz"], explorer: "https://monadscan.com",
    native: { symbol: "MON", decimals: 18 }, goplus: "143", dexscreener: "monad", logoKey: "monad-mainnet",
  }),
  sol({
    key: "solana", label: "Solana", testnet: false,
    rpcUrls: ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"], explorerQuery: "",
    usdc: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 }, walletChain: "solana:mainnet", dexscreener: "solana",
    stables: [{ address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 }, { address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", symbol: "USDT", decimals: 6 }],
  }),
];

/** Chains on which a sale can actually be made (escrow deployed). */
export const OTC_TRADE_CHAINS = OTC_CHAINS.filter((c) => c.otc);

export function otcChain(key: string | null | undefined): OtcChain | undefined {
  return OTC_CHAINS.find((c) => c.key === key);
}

export function explorerTx(c: OtcChain, tx: string): string {
  return c.family === "evm" ? `${c.explorer}/tx/${tx}` : `https://solscan.io/tx/${tx}${c.explorerQuery}`;
}

export function explorerAddr(c: OtcChain, a: string): string {
  return c.family === "evm" ? `${c.explorer}/address/${a}` : `https://solscan.io/account/${a}${c.explorerQuery}`;
}

/** The verified stablecoin at `address` on `c` (case-insensitive for EVM), if it is one. */
export function stableOf(c: OtcChain, address: string): Stable | undefined {
  const a = c.family === "evm" ? address.toLowerCase() : address;
  return (c.stables ?? []).find((s) => (c.family === "evm" ? s.address.toLowerCase() : s.address) === a);
}

export const OTC_KINDS = ["ERC20", "ERC721", "ERC1155", "VEST", "LOCK"] as const;
export type OtcKind = (typeof OTC_KINDS)[number];
