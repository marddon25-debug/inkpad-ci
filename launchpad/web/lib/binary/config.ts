// Up / Down markets (pooled binary rounds, contracts in pushapp/binary-markets). Pure data: the
// browser, the server and the node tests load the same table.
//
// DARK unless NEXT_PUBLIC_BINARY_MARKETS=1. Even then the page trades only on a deployment named
// in deployments.json (or NEXT_PUBLIC_BINARY_DEPLOYMENT for a testnet / local devnet); a mainnet
// entry needs "confirmed": true, which only the owner's post-deploy verification writes.
import deployments from "./deployments.json";

export const BINARY_MARKETS_ENABLED = process.env.NEXT_PUBLIC_BINARY_MARKETS === "1";

export type BinaryKind = "index" | "stock" | "crypto";

export interface BinaryMarketInfo {
  key: string;
  name: string;
  kind: BinaryKind;
  /** Pyth symbol and feed id (catalogue read 2026-12-08). */
  symbol: string;
  feedId: `0x${string}`;
}

/** Pyth schedule strings (lib/binary/hours.ts reads them). The equity one carries the holidays. */
export const EQUITY_SCHEDULE =
  "America/New_York;0930-1600,0930-1600,0930-1600,0930-1600,0930-1600,C,C;1126/C,1127/0930-1300,1224/0930-1300,1225/C,0101/C,0118/C,0215/C,0326/C,0531/C,0618/C,0705/C";
export const CRYPTO_SCHEDULE = "America/New_York;O,O,O,O,O,O,O;";

export const BINARY_CATALOG: BinaryMarketInfo[] = [
  { key: "NDX", name: "Nasdaq 100", kind: "index", symbol: "Equity.Index.US100/USD", feedId: "0x09a53e8f54215c0ad456ffbef1ed893f824eb65e15168b64151e52e53389be00" },
  { key: "SPX", name: "S&P 500", kind: "index", symbol: "Equity.Index.US500/USD", feedId: "0xe266cf0bf9a358bb19c4269f59b3d2e6258ecda5b0707e758f00c087f4baa3e9" },
  { key: "AAPL", name: "Apple", kind: "stock", symbol: "Equity.US.AAPL/USD", feedId: "0x49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688" },
  { key: "MSFT", name: "Microsoft", kind: "stock", symbol: "Equity.US.MSFT/USD", feedId: "0xd0ca23c1cc005e004ccf1db5bf76aeb6a49218f43dac3d4b275e92de12ded4d1" },
  { key: "NVDA", name: "Nvidia", kind: "stock", symbol: "Equity.US.NVDA/USD", feedId: "0xb1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593" },
  { key: "TSLA", name: "Tesla", kind: "stock", symbol: "Equity.US.TSLA/USD", feedId: "0x16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1" },
  { key: "AMZN", name: "Amazon", kind: "stock", symbol: "Equity.US.AMZN/USD", feedId: "0xb5d0e0fa58a1f8b81498ae670ce93c872d14434b72c364885d4fa1b257cbb07a" },
  { key: "GOOGL", name: "Alphabet", kind: "stock", symbol: "Equity.US.GOOGL/USD", feedId: "0x5a48c03e9b9cb337801073ed9d166817473697efff0d138874e0f6a33d6d5aa6" },
  { key: "META", name: "Meta", kind: "stock", symbol: "Equity.US.META/USD", feedId: "0x78a3e3b8e676a8f73c439f5d749737034b139bbbe899ba5775216fba596607fe" },
  { key: "BTC", name: "Bitcoin", kind: "crypto", symbol: "Crypto.BTC/USD", feedId: "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
  { key: "ETH", name: "Ethereum", kind: "crypto", symbol: "Crypto.ETH/USD", feedId: "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
  { key: "SOL", name: "Solana", kind: "crypto", symbol: "Crypto.SOL/USD", feedId: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
];

export const scheduleOf = (m: BinaryMarketInfo) => (m.kind === "crypto" ? CRYPTO_SCHEDULE : EQUITY_SCHEDULE);
export const marketByFeed = (feedId: string) => BINARY_CATALOG.find((m) => m.feedId.toLowerCase() === feedId.toLowerCase()) ?? null;

export interface BinaryDeployment {
  key: string;
  label: string;
  chainId: number;
  testnet: boolean;
  rpcUrls: string[];
  explorer: string;
  /** BinaryRounds */
  address: `0x${string}`;
  stake: { address: `0x${string}`; symbol: string; decimals: number };
  confirmed?: boolean;
}

/** Arc mainnet. Never accepted from the env override, only from a confirmed deployments.json entry. */
export const ARC_MAINNET_CHAIN_ID = 5042;

const ADDR = /^0x[0-9a-fA-F]{40}$/;
function valid(d: unknown): d is BinaryDeployment {
  const x = d as BinaryDeployment | null;
  return !!x && Number.isInteger(x.chainId) && ADDR.test(x.address ?? "") && ADDR.test(x.stake?.address ?? "") && Array.isArray(x.rpcUrls) && x.rpcUrls.length > 0 && Number.isInteger(x.stake.decimals);
}

/**
 * The deployment the page trades on, or null (the page then says markets are not live).
 * Order: NEXT_PUBLIC_BINARY_DEPLOYMENT (JSON; testnet or local only), else the deployments.json
 * entry named by NEXT_PUBLIC_BINARY_CHAIN (default "arc-testnet").
 */
export function binaryDeployment(env: Record<string, string | undefined> = { NEXT_PUBLIC_BINARY_DEPLOYMENT: process.env.NEXT_PUBLIC_BINARY_DEPLOYMENT, NEXT_PUBLIC_BINARY_CHAIN: process.env.NEXT_PUBLIC_BINARY_CHAIN }, table: Record<string, unknown> = deployments): BinaryDeployment | null {
  const raw = env.NEXT_PUBLIC_BINARY_DEPLOYMENT;
  if (raw) {
    try {
      const d = JSON.parse(raw);
      if (valid(d) && d.chainId !== ARC_MAINNET_CHAIN_ID) return { ...d, testnet: true, confirmed: false };
    } catch {
      /* fall through to the file */
    }
    return null;
  }
  const d = table[env.NEXT_PUBLIC_BINARY_CHAIN || "arc-testnet"];
  if (!valid(d)) return null;
  if (!d.testnet && d.confirmed !== true) return null;
  return d;
}

/**
 * The terms a wallet accepts on chain before its first bet. The contract stores keccak256 of this
 * exact text (BinaryRounds.termsHash); the page refuses to offer a bet when they differ, so a user
 * never signs a hash for text they were not shown. Changing a character means a new setTerms.
 * DRAFT wording: counsel replaces it before any mainnet launch.
 */
export const BINARY_TERMS_VERSION = "draft-2026-12-08";
export const BINARY_TERMS_TEXT = [
  `UniPad Up / Down markets terms (${BINARY_TERMS_VERSION}).`,
  "1. I am 18 or older, or the age of majority where I live if that is higher.",
  "2. I am not a resident of, or located in, a country where this product is not offered, and I am not using a VPN or similar tool to appear elsewhere.",
  "3. I understand that every position can lose its whole stake, that a stake cannot be withdrawn once placed, and that the payout shown before I confirm is an estimate that moves until bets close.",
  "4. I understand the platform takes a fixed fee from each settled pool, shown on the round before I confirm, and never takes the other side of my position.",
  "5. I understand rounds settle on the oracle price and are refunded in full when one side is empty, when the two prices are equal, or when no valid price arrives in time.",
  "6. This is not investment advice and I am staking only money I can afford to lose.",
].join("\n");
