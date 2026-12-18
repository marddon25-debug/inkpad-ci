// Candidate DIVIDEND PAYOUT assets - the ERC-20 a creator's holders get paid in.
//
// This module is DATA ONLY and deliberately NOT `server-only`: the picker renders these
// labels, so it has to be importable from the client. Every live number (cost, depth,
// availability) comes from lib/server/backing.ts, which prices this list against the
// chain's own venues. Nothing here is a claim about liquidity.
//
// ── WHY EVERY ADDRESS IS CITED ──────────────────────────────────────────────────────────
// The launch token is never sold to fund a payout: the V2DividendRouter skims `quoteSkimBps`
// off the buyer's incoming QUOTE and the vault converts that quote into the asset picked
// here. So a wrong address does not fail loudly - it silently converts a creator's holder
// dividends into a token that is not the one on the label, forever, for an immutable launch.
//
// The bar for an entry is therefore all three of:
//   1. eth_getCode non-empty at chain id 56, and symbol()/name()/decimals() eth_called and
//      matching what is written below (decimals especially - see XAUt0 and the stables);
//   2. an independent registry that maps THAT ADDRESS to that issuer's asset. CoinGecko's
//      per-contract endpoint (/api/v3/coins/binance-smart-chain/contract/<addr>) was used,
//      because it resolves address -> coin, which is the direction that matters;
//   3. for the tokenised-equity families, FAMILY IDENTITY: every member is a beacon proxy
//      onto one beacon, so a member either belongs to the family or it does not. This is
//      the check that separates the real tokens from the impersonators, and BNB Chain is
//      full of impersonators - "NVIDIA Tokenized bStocks" and "Tesla Tokenized bStocks"
//      exist at a dozen vanity ...7777 addresses with live PancakeSwap pairs and five-figure
//      daily volume. They self-report the right symbol() and name(). Only the code identity
//      tells them apart.
// Anything that could not clear all three was left out. A short honest list beats a long
// guessed one, and an omission costs a creator one option while a wrong address costs them
// the whole dividend stream.
//
// All BNB Chain entries below were read live on 2026-08-01 at chain id 56 via the keyless
// public RPC https://bsc-rpc.publicnode.com.

import { quotesFor, type LaunchpadChain } from "@/lib/chains";

/**
 * `commodity` is an addition to the equity/etf/stable/bluechip set, not a re-use of one of
 * them. XAUt0 is redeemable gold: filing it under "etf" would tell a creator it tracks a
 * fund, and under "bluechip" that it is a crypto asset, and both are the kind of small lie
 * that ends up in front of a user. A category the UI does not recognise renders as unknown,
 * which is visible; a wrong category renders as confident and wrong.
 */
/**
 * `unverified` is the category for an address a CREATOR typed rather than one this file
 * vouches for. It exists so the two can never be confused on the wire: everything else in
 * this union is a claim about an issuer that someone checked, and the custom escape hatch
 * checks a market, not an issuer. Naming it after what it is not is the honest label -
 * calling it "equity" because the creator said so would launder a guess into a fact.
 */
export type PayoutCategory = "equity" | "etf" | "commodity" | "stable" | "bluechip" | "unverified";

/**
 * PRESENTATION ORDER, and it is a recommendation rather than a taxonomy.
 *
 * Stables come first because they are what most creators should pick, and the reason is
 * measured rather than editorial. A dividend paid in a stable is worth what it was worth when
 * it was earned; a dividend paid in an equity carries that company's price risk on top of the
 * launch's own, in an asset the holder did not choose and cannot opt out of. The conversion
 * costs also separate cleanly - on BNB Chain at block 113,787,782 the four liquid stables
 * price at 0 bps on the best route while the equities run 0 to 176 bps and the illiquid tail
 * runs into thousands - so "cheapest first" and "safest first" happen to agree here, but they
 * are different claims and only this one is about risk.
 *
 * The picker groups on this and nothing else, so a category added without a rank sorts last,
 * which is the safe default: an ungrouped row is visible and out of the way, where an
 * incorrectly promoted one is confidently wrong.
 */
export const CATEGORY_RANK: Record<PayoutCategory, number> = {
  stable: 0,
  bluechip: 1,
  commodity: 2,
  etf: 3,
  equity: 4,
  unverified: 5,
};

/** Plural group heading for a category, and the one-line reason it sits where it sits. */
export const CATEGORY_LABEL: Record<PayoutCategory, { title: string; blurb: string }> = {
  stable: {
    title: "Stablecoins",
    blurb: "What most launches should pay in: the dividend keeps the value it had when it was earned.",
  },
  bluechip: { title: "Crypto bluechips", blurb: "Deep, familiar, and volatile - holders take that price risk on top of the launch's." },
  commodity: { title: "Commodities", blurb: "Redeemable hard assets." },
  etf: { title: "Index funds", blurb: "Tokenised funds. Depth is thinner than the underlying and lives on one venue." },
  equity: { title: "Tokenised equities", blurb: "One company's price risk, handed to every holder. Check the conversion cost before picking one." },
  unverified: { title: "Custom address", blurb: "Nobody verified this issuer - only its market was measured." },
};

export interface PayoutAsset {
  address: string;
  symbol: string;
  /** Display name. Says what the thing IS, not what the contract self-reports. */
  name: string;
  decimals: number;
  category: PayoutCategory;
  /**
   * Issuer allowlist on TRANSFER: the vault can buy it and a holder still cannot receive it.
   * Stated per asset rather than inferred, because the failure is silent and lands months
   * later on a holder's claim, and because "no chip rendered" must mean "checked and open"
   * rather than "nobody wired the field". Every entry below was checked by eth_calling
   * `transfer` FROM the live pool TO a fresh never-allowlisted EOA on 2026-08-01: all 13
   * with a pool succeeded, so every one is `false` today. SPYx has no pool to source a
   * balance from, but it shares an implementation with TSLAx and MSTRx (both tested open),
   * and the gate would live in that shared implementation if it existed.
   */
  permissioned?: boolean;
  /** Rendered next to the row. Reserved for facts a creator would regret not knowing. */
  note?: string;
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  BNB CHAIN (chain id 56)
// ─────────────────────────────────────────────────────────────────────────────────────────
// Read this list next to the measured depth, because the two tell different stories. BNB
// Chain hosts ~560 tokenised-equity contracts (CoinGecko lists that many with a BSC address:
// Ondo's 100+, Backed's xStocks, the bStocks family). Almost none of them are buyable. Every
// candidate below was priced against PancakeSwap/Uniswap on 2026-08-01 before being kept or
// dropped, and the survivors are the ones a conversion can actually clear.
const BSC_MAINNET: PayoutAsset[] = [
  // ── The pairing asset itself. Costs nothing because nothing is converted. ──
  // WBNB: symbol() "WBNB", name() "Wrapped BNB", decimals() 18. Same address chains.ts
  // already carries as the BSC base asset, so a mismatch here would break the launch, not
  // just the picker.
  { address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", symbol: "WBNB", name: "Wrapped BNB", decimals: 18, category: "bluechip" },

  // ── Stables. All FOUR of the liquid BSC stables are 18-DECIMAL, not 6. ──
  // This is the single most expensive copy-paste on this chain (BSC_MAINNET.md trap #3):
  // an amount sized off a 6-decimal assumption is out by 10^12.
  // USDT: symbol() "USDT", name() "Tether USD", decimals() 18, supply 9.18e9.
  //       CoinGecko -> binance-bridged-usdt-bnb-smart-chain.
  { address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT", name: "Tether USD (Binance-Peg)", decimals: 18, category: "stable" },
  // USDC: symbol() "USDC", name() "USD Coin", decimals() 18, supply 1.59e9.
  //       CoinGecko -> binance-bridged-usdc-bnb-smart-chain. NOT Circle-native USDC; there
  //       is no Circle-issued USDC on BNB Chain, and labelling it as such would be a lie.
  { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", symbol: "USDC", name: "USD Coin (Binance-Peg)", decimals: 18, category: "stable" },
  // USD1: symbol() "USD1", name() "World Liberty Financial USD", decimals() 18, supply 1.41e9.
  //       CoinGecko -> usd1-wlfi (mcap rank 24).
  { address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", symbol: "USD1", name: "World Liberty Financial USD", decimals: 18, category: "stable" },
  // FDUSD: symbol() "FDUSD", name() "First Digital USD", decimals() 18, supply 55.6e6.
  //        CoinGecko -> first-digital-usd (rank 116).
  { address: "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409", symbol: "FDUSD", name: "First Digital USD", decimals: 18, category: "stable" },
  // DAI: symbol() "DAI", name() "Dai Token", decimals() 18, supply 31.1e6.
  //      CoinGecko -> binance-peg-dai. A BRIDGED peg, not Maker's DAI.
  { address: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3", symbol: "DAI", name: "Dai (Binance-Peg)", decimals: 18, category: "stable" },
  // BUSD is deliberately absent. It is on-chain and still has pairs, but Paxos stopped
  // minting it, so pointing an IMMUTABLE payout stream at a wind-down asset is a trap the
  // cost column cannot warn about - depth today says nothing about an issuer's exit.

  // ── Bluechips ──
  // BTCB: symbol() "BTCB", name() "BTCB Token", decimals() 18 (18, not Bitcoin's 8),
  //       supply 65,300. CoinGecko -> binance-bitcoin.
  { address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", symbol: "BTCB", name: "Bitcoin (Binance-Peg)", decimals: 18, category: "bluechip" },
  // ETH: symbol() "ETH", name() "Ethereum Token", decimals() 18, supply 505,000.
  //      CoinGecko -> binance-peg-weth. Bridged, not canonical WETH.
  { address: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", symbol: "ETH", name: "Ethereum (Binance-Peg)", decimals: 18, category: "bluechip" },
  // CAKE: symbol() "Cake", name() "PancakeSwap Token", decimals() 18.
  //       CoinGecko -> pancakeswap-token (rank 105).
  { address: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", symbol: "CAKE", name: "PancakeSwap", decimals: 18, category: "bluechip" },

  // ── Commodity ──
  // XAUt0: symbol() "XAUt", name() "Tether Gold", decimals() 6, supply 13,018.
  //        CoinGecko -> tether-gold-tokens (symbol xaut0), which confirms this is the
  //        OMNICHAIN XAUt0, not Ethereum's XAUt. SIX decimals, and it is the only entry on
  //        this chain that is not 18 - which is exactly why lib/server/backing.ts escalates
  //        its reference probe rather than trusting a probe that rounds to ~140 raw units.
  { address: "0x21cAef8A43163Eea865baeE23b9C2E327696A3bf", symbol: "XAUt0", name: "Tether Gold", decimals: 6, category: "commodity", note: "One token is one troy ounce of gold." },

  // ── Tokenised equities: the bStocks family ──────────────────────────────────────────────
  // Every one of these is a 283-byte beacon proxy whose beacon is hardcoded as an immutable
  // in the bytecode, and all seven carry BYTE-IDENTICAL code pointing at the SAME beacon
  // 0x156D6dce9a4f6139a3406F1f021F1A4880De93a3. That shared beacon is the family identity:
  // the ...7777 impersonators carry 45-byte and 2,995-byte code and cannot fake it.
  // Each address additionally resolves on CoinGecko to "<Company> (bStocks Tokenized Stock)".
  // Transfers were simulated (eth_call `transfer` from the live PancakeSwap pool to a fresh
  // EOA) and none of them is allowlist-gated, which matters here: a KYC-gated payout asset
  // would let the vault buy it and leave holders unable to move it.
  { address: "0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A", symbol: "AAPLB", name: "Apple (bStocks)", decimals: 18, category: "equity" },
  { address: "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436", symbol: "NVDAB", name: "NVIDIA (bStocks)", decimals: 18, category: "equity" },
  { address: "0x5b1910eAaD6450E50f816082Aa078C41F10C292f", symbol: "TSLAB", name: "Tesla (bStocks)", decimals: 18, category: "equity" },
  { address: "0x3F53De71c126BdaBAe20f9cD64848d317f6C3238", symbol: "GOOGLB", name: "Alphabet (bStocks)", decimals: 18, category: "equity" },
  { address: "0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0", symbol: "MSFTB", name: "Microsoft (bStocks)", decimals: 18, category: "equity" },
  { address: "0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0", symbol: "METAB", name: "Meta Platforms (bStocks)", decimals: 18, category: "equity" },
  { address: "0x205812CdBed920aFf76C6580abD681a46D11efc7", symbol: "QQQB", name: "Invesco QQQ Trust (bStocks)", decimals: 18, category: "etf" },

  // ── Tokenised equities: Ondo Global Markets ─────────────────────────────────────────────
  // Same construction, different issuer: 824-byte ERC-1967 beacon proxies, all four reading
  // beacon 0xc046b05A920e4B412815934DD8E58904dDA73315 out of the same storage slot, all four
  // resolving on CoinGecko to "<Company> (Ondo Tokenized ...)". Ondo publishes 100+ of these
  // on BNB Chain; only the four below had a route worth measuring on 2026-08-01, and only
  // two of the four had one past ~1 BNB. The rest are omitted rather than listed dead.
  { address: "0xA9eE28C80f960B889dFbd1902055218cBa016F75", symbol: "NVDAon", name: "NVIDIA (Ondo)", decimals: 18, category: "equity" },
  { address: "0x2494b603319d4D9F9715c9f4496d9E0364B59d93", symbol: "TSLAon", name: "Tesla (Ondo)", decimals: 18, category: "equity" },
  { address: "0x091FC7778e6932d4009B087B191D1EE3bac5729A", symbol: "GOOGLon", name: "Alphabet Class A (Ondo)", decimals: 18, category: "equity" },
  { address: "0x6a708EAD771238919D85930b5a0f10454E1C331a", symbol: "SPYon", name: "SPDR S&P 500 ETF (Ondo)", decimals: 18, category: "etf" },

  // ── Tokenised equities: Backed xStocks ──────────────────────────────────────────────────
  // Verified to the same standard and kept ON PURPOSE despite having no usable depth here:
  // xStocks is the best-known tokenised-equity brand, its liquidity lives on Solana, and a
  // creator who goes looking for TSLAx and does not find it in our list will go and find an
  // address somewhere else. Listing them lets the cost column answer the question honestly
  // ("verified, and not buyable on this chain") instead of leaving a gap for an impersonator
  // to fill. All three are 2,138-byte proxies sharing one implementation
  // (0x65c40d624Af3b18C109Fbf87b7deFf34cDC5F19b), one proxy admin and one owner.
  { address: "0x8aD3c73F833d3F9A523aB01476625F269aEB7Cf0", symbol: "TSLAx", name: "Tesla xStock", decimals: 18, category: "equity" },
  { address: "0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48", symbol: "SPYx", name: "S&P 500 xStock", decimals: 18, category: "etf" },
  { address: "0xAE2f842EF90C0d5213259Ab82639D5BBF649b08E", symbol: "MSTRx", name: "MicroStrategy xStock", decimals: 18, category: "equity" },
];

// BNB TESTNET (chain id 97). The rehearsal chain has one asset with a market: WBNB, which
// is also the base. Address taken from lib/chains.ts, where it is verified against the
// PancakeSwap testnet router's own WETH() rather than copied from a list. Anything else here
// would be a faucet token with a fake pair, so there is nothing else to add.
const BNB_TESTNET: PayoutAsset[] = [
  { address: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", symbol: "WBNB", name: "Wrapped BNB (testnet)", decimals: 18, category: "bluechip" },
];

/**
 * Curated candidates per chain key. A chain that is absent is NOT an empty product - it
 * falls through to the chain's own verified quote assets below. Nothing is added to this map
 * that has not been read off that chain.
 */
export const PAYOUT_ASSETS: Record<string, PayoutAsset[]> = {
  "bsc-mainnet": BSC_MAINNET,
  "bnb-testnet": BNB_TESTNET,
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Every asset a creator may pick on this chain: the curated list, plus the chain's own
 * pairing assets.
 *
 * The quote assets are folded in rather than duplicated because lib/chains.ts already holds
 * them and already verified them on-chain, and because the pairing asset must ALWAYS be
 * offerable: it is the vault's fallback when a conversion fails, so a picker that cannot
 * show it is hiding the one option that can never break. On a chain with no curated list
 * this is the whole answer, which is the honest degradation - a real, verified, very short
 * list beats a plausible invented one.
 */
// The stablecoins we serve as quotes, by symbol - used only to categorize a folded-in quote
// for display grouping. An unknown symbol is a bluechip, never assumed stable.
const STABLE_SYMBOLS = new Set(["USDC", "USDT", "USDT0", "USDG", "USDE", "AUSD", "DAI", "USD1", "FDUSD", "BUSD", "EURC"]);

export function payoutAssetsFor(chain: LaunchpadChain): PayoutAsset[] {
  const curated = PAYOUT_ASSETS[chain.key] ?? [];
  const out = [...curated];
  for (const q of quotesFor(chain)) {
    if (!q.address || out.some((a) => same(a.address, q.address))) continue;
    out.push({
      address: q.address,
      symbol: q.symbol,
      // No display name is known for a bare quote entry, and inventing one ("USD Coin"
      // for an address whose issuer we have not checked on THIS chain) is the exact
      // mistake this file exists to prevent.
      name: q.symbol,
      decimals: q.decimals,
      // Explicit stable set, not a "US" prefix guess: the prefix mislabels AUSD/EURC/DAI and
      // would wrongly assert stability for any "US"-prefixed non-stable. Unknown -> bluechip.
      category: STABLE_SYMBOLS.has(q.symbol.toUpperCase()) ? "stable" : "bluechip",
    });
  }
  return out;
}

/** Curated-ness is a real signal: it means someone verified the issuer, not just the ABI. */
export function isCurated(chainKey: string, address: string): boolean {
  return (PAYOUT_ASSETS[chainKey] ?? []).some((a) => same(a.address, address));
}
