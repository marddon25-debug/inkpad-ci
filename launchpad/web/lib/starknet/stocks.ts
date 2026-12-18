// STARKPad "Stocks" tab (dark: NEXT_PUBLIC_STARKNET_STOCKS=1). It lists ONLY tokenized stocks whose issuer itself
// publishes the Starknet address, and only once they trade in a real pool. Research 2026-12-06 (side-session note
// starknet-stocks-phase1.md):
//   - AVNU's full list (3,401 tokens) holds no issuer-backed stock, only zero-volume memecoins named after companies;
//   - xStocks' 12 chains (Ethereum, Solana, BSC, Mantle, TON, Ink, X Layer, Arbitrum, Tron, HyperEVM, Optimism, Monad)
//     leave out Starknet; Ondo, Robinhood and Coinbase stock tokens aren't on Starknet either.
// So the allowlist is EMPTY today. Adding an entry needs the issuer's own page naming the Starknet address
// (attestationUrl) and a pool of at least MIN_POOL_USD. Nothing here deploys or custodies anything: trades go through
// the existing STARKPad swap (AVNU / Ekubo).

export interface VerifiedStarknetStock {
  address: string;
  symbol: string;
  name: string;
  /** the real-world ticker it tracks */
  ticker: string;
  issuer: string;
  /** the ISSUER's own page that names this Starknet address (https) */
  attestationUrl: string;
  /** the issuer's terms: who may hold it */
  termsUrl: string;
  decimals: number;
  /** pool depth (USD) measured when it was added */
  poolUsd: number;
  verifiedAt: string;
}

/** Below this, a "stock" can be moved by a few hundred dollars: not listed. */
export const MIN_POOL_USD = 50_000;

/** Issuer-backed stock tokens on Starknet. Empty on purpose: no issuer has listed one here yet. */
export const VERIFIED_STARKNET_STOCKS: readonly VerifiedStarknetStock[] = [];

/** Tokens on Starknet named after a company or ETF that no issuer stands behind (AVNU list, read 2026-12-06; every one
 * tagged Unknown/Unruggable with $0 daily volume). Never listed, and named in the tab so a visitor can recognise them. */
export const STOCK_IMPOSTORS: readonly { address: string; symbol: string; name: string; poses: string }[] = [
  { address: "0x1491e45f45f5381cac7100607812bd9fc069bcb3c7824f1cc4eb96ea4c160c3", symbol: "TSLA", name: "ELONCOPTER", poses: "Tesla" },
  { address: "0x4537dd672090853816da744a6dcae4ed09a9b2e227d86c18dddb3cd58396f6d", symbol: "tTSLA", name: "TSLA Token", poses: "Tesla" },
  { address: "0x3b1005dbaf6d494a8879528fc8bc22d00060b281e4eb77be0b8b0439e31d9e4", symbol: "FTR", name: "Flying Tesla Roadster", poses: "Tesla" },
  { address: "0x2e9b658802a7353027e95d52bb568071c6aacb45a7917be62e53f7e9ba395eb", symbol: "NVIDIA", name: "NVIDIA", poses: "Nvidia" },
  { address: "0x686eb6ea91743619623a8c27dcdd6d91d59d00b2865f3113027f0747fc9f01c", symbol: "tNVDA", name: "NVDA Token", poses: "Nvidia" },
  { address: "0x422bc533665662bd95b0f20cb589c4bdd5f9cb2c2872ec5679dc06b76d790a4", symbol: "tQQQ", name: "QQQ Token", poses: "Invesco QQQ" },
  { address: "0x378f1154fdb6a8c5e7a152cab042b19d3279fcad2f0ee6acfcbc05fb5081402", symbol: "tQQQ", name: "QQQ Token", poses: "Invesco QQQ" },
  { address: "0x286b5ba5c10a268eb3f7341338d0c4d7bdab0349b921db4b20fb4694d8ab3e5", symbol: "AMAZON", name: "AMAZON", poses: "Amazon" },
  { address: "0x1dc0bde3113cd22b5f4c94eeada1a271e006684023b1f5ce6ea031f54290bbb", symbol: "ALPHA", name: "ALPHABET", poses: "Alphabet" },
  { address: "0x3d4080319db3d24054b5410f29ea60e325675a378619645bf68bedeead06d8d", symbol: "GQI", name: "Google Quantum Inu", poses: "Alphabet" },
  { address: "0x5269c19a860f015b0237051e76d957525a46ab0987732916ef917af681e3603", symbol: "META", name: "META", poses: "Meta" },
  { address: "0x2be067e9b80ad03103cf1d422100e21a514bc66ff5e4135a24a438ea05df62d", symbol: "DIEM", name: "Facebook Coin", poses: "Meta" },
  { address: "0x561934625321a57c250dc196672fff9c3cac2a8e2d87ebb105bd64d3ba4a749", symbol: "DIEM", name: "the Facebook Coin", poses: "Meta" },
  { address: "0x234f209a27cba339d903cbdca2ff2686fc2e103db10b9959df229de6988e33d", symbol: "MSTR", name: "Micro Strategy", poses: "Strategy" },
  { address: "0x691ab748e07d26e7645146796ab0b07f2408427230ca8f1c3ad8c2a33eb5b80", symbol: "COIN", name: "StarkCoin", poses: "Coinbase" },
  { address: "0x1cb5388dbe6bef6b7feda311b4bf697a01d2848ebc2b15499ba0f3a9c048519", symbol: "BSTOCK", name: "BSTOCK", poses: "a stock token" },
];

/** Starknet address in canonical form (0x + 64 hex), "" when it isn't one. */
export function snNorm(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const n = BigInt(s);
  if (n === 0n || n >= 1n << 251n) return "";
  return "0x" + n.toString(16).padStart(64, "0");
}

// A symbol or name that claims a stock: tickers (with the t/x/b prefixes and x/on suffixes issuers and copycats use)
// and company / ETF names. Matching one without an attestation is refused.
const TICKERS = ["TSLA", "NVDA", "AAPL", "MSFT", "GOOGL", "GOOG", "AMZN", "META", "MSTR", "COIN", "SPY", "QQQ", "HOOD", "CRCL", "NFLX", "AMD", "INTC", "PLTR", "AVGO", "ORCL", "TSM", "BABA", "GME", "AMC", "DIS", "JPM", "KO", "PEP", "WMT", "UBER", "MU", "IVV", "VOO", "VTI", "GLD", "TQQQ"];
const TICKER_RE = new RegExp(`^(?:t|x|b|d|s)?(?:${TICKERS.join("|")})(?:x|on|\\.d|\\.b)?$`, "i");
const NAME_RE = /\b(tesla|nvidia|apple inc|microsoft|alphabet|google|amazon|meta platforms|facebook|micro ?strategy|coinbase|robinhood markets|circle internet|netflix|palantir|broadcom|s&p ?500|nasdaq|invesco|xstocks?|tokenized (?:stock|equity|share)s?|stock token|equity token)\b|\b\w*stock\b/i;

export function claimsStock(t: { symbol?: string; name?: string }): boolean {
  const sym = (t.symbol ?? "").trim();
  return TICKER_RE.test(sym) || NAME_RE.test(sym) || NAME_RE.test(t.name ?? "");
}

export type StockVerdict =
  | { kind: "verified"; stock: VerifiedStarknetStock }
  | { kind: "refused"; reason: "impostor"; poses: string }
  | { kind: "refused"; reason: "no-attestation" }
  | { kind: "unknown" };

/** Is this an entry we may list? (issuer page over https, the issuer's terms, a real pool, a valid address) */
export function listable(s: VerifiedStarknetStock): boolean {
  return !!snNorm(s.address) && /^https:\/\//.test(s.attestationUrl) && /^https:\/\//.test(s.termsUrl) && s.poolUsd >= MIN_POOL_USD && !!s.issuer.trim() && !!s.ticker.trim();
}

/** The verified list as the tab shows it: entries that pass `listable`, never a known impostor, one per address. */
export function listedStocks(list: readonly VerifiedStarknetStock[] = VERIFIED_STARKNET_STOCKS): VerifiedStarknetStock[] {
  const bad = new Set(STOCK_IMPOSTORS.map((x) => snNorm(x.address)));
  const seen = new Set<string>();
  return list.filter((s) => {
    const a = snNorm(s.address);
    if (!listable(s) || bad.has(a) || seen.has(a)) return false;
    seen.add(a);
    return true;
  });
}

/** What the tab says about a token: verified, refused (named look-alike, or claims a stock with no issuer attestation),
 * or unknown (an address that is neither: still not a stock we list). */
export function starknetStockVerdict(t: { address: string; symbol?: string; name?: string }, list: readonly VerifiedStarknetStock[] = VERIFIED_STARKNET_STOCKS): StockVerdict {
  const a = snNorm(t.address);
  const imp = STOCK_IMPOSTORS.find((x) => snNorm(x.address) === a);
  if (a && imp) return { kind: "refused", reason: "impostor", poses: imp.poses };
  const ok = a ? listedStocks(list).find((s) => snNorm(s.address) === a) : undefined;
  if (ok) return { kind: "verified", stock: ok };
  if (claimsStock(t)) return { kind: "refused", reason: "no-attestation" };
  return { kind: "unknown" };
}

export const STARKNET_STOCKS_ON = process.env.NEXT_PUBLIC_STARKNET_STOCKS === "1";
