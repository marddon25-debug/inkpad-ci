// Tokenized stocks: the catalog /stocks lists and what each issuer allows.
//
// Every address comes from lib/generated/stocks.json, written by scripts/stocks-catalog.mjs,
// which reads each token on chain before listing it (see that script). Prices, balances and the
// issuer switches (paused, blocked, frozen) are never stored here: they are read live.
import catalog from "./generated/stocks.json";

export type StockChain = "robinhood" | "solana";
export type StockIssuer = "robinhood" | "xstocks" | "backpack" | "ondo";

export interface Stock {
  chain: StockChain;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  issuer: StockIssuer;
  icon?: string;
  controls?: { freezeAuthority: string | null; pauseAuthority: string | null; permanentDelegate: string | null; scaledUi: boolean };
}

export const STOCKS: readonly Stock[] = (catalog as { stocks: Stock[] }).stocks;
export const STOCKS_VERIFIED_AT: string = (catalog as { verifiedAt: string }).verifiedAt;

export const STOCK_CHAINS: Record<StockChain, { label: string; chainId: number; explorer: string; route: string }> = {
  robinhood: { label: "Robinhood Chain", chainId: 4663, explorer: "https://robinhoodchain.blockscout.com", route: "KyberSwap" },
  solana: { label: "Solana", chainId: 792703809, explorer: "https://solscan.io", route: "Jupiter" },
};

/** Issuer facts shown beside every asset. `onchain` is what the contract itself can do (read from
 *  the chain by the catalog script); `terms` is who the issuer says may hold it. */
export const ISSUERS: Record<StockIssuer, { label: string; url: string; terms: string; onchain: string }> = {
  robinhood: {
    label: "Robinhood Stock Tokens",
    url: "https://robinhood.com/eu/en/",
    terms: "Issued for eligible Robinhood EU customers. Not offered to US persons.",
    onchain: "The issuer can pause all transfers and block single addresses.",
  },
  xstocks: {
    label: "xStocks (Backed)",
    url: "https://xstocks.fi/",
    terms: "Not offered to US persons or in other restricted jurisdictions.",
    onchain: "The issuer can pause, freeze accounts and move tokens (permanent delegate).",
  },
  backpack: {
    label: "Backpack Securities",
    url: "https://backpack.exchange/",
    terms: "Not offered to US persons; some other regions are excluded too.",
    onchain: "The issuer can pause, freeze accounts and move tokens (permanent delegate).",
  },
  ondo: {
    label: "Ondo Global Markets",
    url: "https://ondo.finance/global-markets",
    terms: "Not offered to US persons or in other restricted jurisdictions.",
    onchain: "The issuer can pause, freeze accounts and move tokens.",
  },
};

export const stockKey = (s: Pick<Stock, "chain" | "address">) => `${s.chain}:${s.chain === "solana" ? s.address : s.address.toLowerCase()}`;

export function findStock(chain: string, address: string): Stock | null {
  if (chain !== "robinhood" && chain !== "solana") return null;
  const k = stockKey({ chain, address });
  return STOCKS.find((s) => stockKey(s) === k) ?? null;
}

/** What a stock can be bought with / sold for on its chain. Native first. */
export interface PayAsset { symbol: string; address: string; decimals: number; native: boolean }
export const PAY_ASSETS: Record<StockChain, readonly PayAsset[]> = {
  robinhood: [
    { symbol: "ETH", address: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", decimals: 18, native: true },
    { symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6, native: false },
  ],
  solana: [
    { symbol: "SOL", address: "So11111111111111111111111111111111111111112", decimals: 9, native: true },
    { symbol: "USDC", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, native: false },
  ],
};

/** The one aggregator router a Robinhood Chain stock trade may be sent to (KyberSwap
 *  MetaAggregationRouterV2, the address Kyber's API returns on chain 4663, code checked in tests). */
export const KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";

/** The platform's Solana wallet for the app fee on Solana stock trades: NEXT_PUBLIC_APP_FEE_RECIPIENT_SOL,
 *  else the bridge's Solana fee wallet. Unset or malformed = no fee on Solana (fail closed: a fee
 *  sent to a wrong address is unrecoverable). Referenced literally so Next inlines it. */
export function stockFeeWalletSol(): string | null {
  const s = String(process.env.NEXT_PUBLIC_APP_FEE_RECIPIENT_SOL || process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT_SOL || "").trim();
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) ? s : null;
}
