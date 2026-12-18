/** PAIRING ASSETS WAITING ON THE PLATFORM OWNER. NOT OFFERED ANYWHERE.
 *
 *  Each one is a liquid major on a live chain that the chain's pad v3 does NOT accept yet: read
 *  2026-10-16, `Launchpad.quoteAllowed(asset)` is false for every row. Offering an asset the pad
 *  refuses only produces a reverted launch, so these stay out of `quotes` in lib/chains.ts (and
 *  out of every picker) until the owner allows them on chain. Moving a row into `quotes` is the
 *  second half of that change, and the tests refuse a row that is in both places.
 *
 *  THE OWNER CALL. The pad's admin (0xa627...4444, the same EOA on every pad below) calls
 *  `setQuotes(address[] quotes, bool allowed, uint256[] units)` once per chain with the rows in
 *  order and `allowed = true`. `ownerCall(key)` prints it. `unit` is the opening-cap unit in raw
 *  token units (0 = one whole token), picked by the scripts/cap-units.mjs rule (smallest
 *  {1,2,5} x 10^k raw units worth at least $0.95 at the 2026-10-16 CoinGecko price); copy it into
 *  lib/generated/capUnits.json when the row moves into `quotes`.
 *
 *  WHAT WAS CHECKED FOR EVERY ROW (2026-10-16):
 *  - on chain: code present, `symbol()` and `decimals()` equal the row, decimals <= 27 (the pad's
 *    QDec guard), unit <= TOTAL_SUPPLY / MAX_OPEN_MCAP = 1e20 (the pad's BadMcap guard);
 *  - the address against an official list: CoinGecko's per-chain token list plus Uniswap's,
 *    PancakeSwap's or the Superchain list where they carry it, and Chainlink's CCIP token
 *    directory for Robinhood Chain cbBTC (the token's own bridge);
 *  - a plain transfer on a fork of the chain delivers exactly the amount sent (no fee on
 *    transfer: the router assumes 1:1 quote transfers);
 *  - a pool against USDC/ETH/the base on DexScreener of at least $250k, so the picker has a depth
 *    to show.
 *
 *  LEFT OUT ON PURPOSE (same day): AIXBT on Base (a transfer delivered 1% less: fee on transfer);
 *  BRETT, TOSHI, DEGEN, KEYCAT, WELL on Base and SHIB, PEPE on BSC (priced below about a cent with
 *  18 decimals, so a $1 opening-cap unit is above the pad's 1e20 ceiling and setQuotes reverts);
 *  ZORA, USDS, KAITO, Mog, USDbC (Base), FDUSD, USDe, wBETH, AVAX (BSC), every Monad and zkSync
 *  candidate (best USDC/ETH pool under $250k: too thin to pair a launch against).
 */

export type PendingQuote = {
  symbol: string;
  address: string;
  decimals: number;
  /** Raw quote units per opening-cap unit for `setQuotes`; "0" = one whole token. */
  unit: string;
  /** Deepest USDC/ETH/base pool on DexScreener, USD, when measured. A snapshot. */
  poolUsd: number;
};

export type PendingChain = {
  /** lib/chains.ts key of the live chain. */
  chain: string;
  chainId: number;
  /** The live pad v3 the call goes to. */
  launchpad: string;
  rows: PendingQuote[];
};

/** The pad admin on Base, BSC and Robinhood Chain (read from `admin()` 2026-10-16). */
export const PAD_ADMIN = "0xa6274c9b22C127143B201294EDdc51C344444444";

export const PENDING_QUOTES: PendingChain[] = [
  {
    chain: "base-mainnet",
    chainId: 8453,
    launchpad: "0xc589e49fdda6b67896a9cf9A2856CE5a00cfAA9b",
    rows: [
      { symbol: "VIRTUAL", address: "0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b", decimals: 18, unit: "2000000000000000000", poolUsd: 4_690_484 },
      { symbol: "USDe", address: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34", decimals: 18, unit: "0", poolUsd: 1_000_411 },
      { symbol: "tBTC", address: "0x236aa50979D5f3De3Bd1Eeb40E81137F22ab794b", decimals: 18, unit: "20000000000000", poolUsd: 957_224 },
      { symbol: "MORPHO", address: "0xBAa5CC21fd487B8Fcc2F632f3F4E8D37262a0842", decimals: 18, unit: "500000000000000000", poolUsd: 929_083 },
      { symbol: "cbXRP", address: "0xcb585250f852C6c6bf90434AB21A00f02833a4af", decimals: 6, unit: "0", poolUsd: 575_570 },
      { symbol: "SKI", address: "0x768BE13e1680b5ebE0024C42c896E3dB59ec0149", decimals: 9, unit: "500000000000", poolUsd: 524_959 },
      { symbol: "UNI", address: "0xc3De830EA07524a0761646a6a4e4be0e114a3C83", decimals: 18, unit: "200000000000000000", poolUsd: 481_256 },
      { symbol: "LINK", address: "0x88Fb150BDc53A65fe94Dea0c9BA0a6dAf8C6e196", decimals: 18, unit: "100000000000000000", poolUsd: 389_514 },
      { symbol: "WBTC", address: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c", decimals: 8, unit: "2000", poolUsd: 301_128 },
    ],
  },
  {
    chain: "bsc-mainnet",
    chainId: 56,
    launchpad: "0xe359a4d558543FbFb3e7fa3767d57E612BBaf3B8",
    rows: [
      { symbol: "lisUSD", address: "0x0782b6d8c4551B9760e74c0545a9bCD90bdc41E5", decimals: 18, unit: "0", poolUsd: 27_920_689 },
      { symbol: "slisBNB", address: "0xB0b84D294e0C75A6abe60171b70edEb2EFd14A1B", decimals: 18, unit: "2000000000000000", poolUsd: 3_860_317 },
      { symbol: "WLFI", address: "0x47474747477b199288bF72a1D702f7Fe0Fb1DEeA", decimals: 18, unit: "20000000000000000000", poolUsd: 2_869_415 },
      { symbol: "SOL", address: "0x570A5D26f7765Ecb712C0924E4De545B89fD43dF", decimals: 18, unit: "10000000000000000", poolUsd: 1_275_955 },
      { symbol: "ASTER", address: "0x000Ae314E2A2172a039B26378814C252734f556A", decimals: 18, unit: "2000000000000000000", poolUsd: 1_004_990 },
      { symbol: "DOGE", address: "0xbA2aE424d960c26247Dd6c32edC70B295c744C43", decimals: 8, unit: "2000000000", poolUsd: 897_208 },
      { symbol: "TWT", address: "0x4B0F1812e5Df2A09796481Ff14017e6005508003", decimals: 18, unit: "2000000000000000000", poolUsd: 549_808 },
      { symbol: "UNI", address: "0xBf5140A22578168FD562DCcF235E5D43A02ce9B1", decimals: 18, unit: "200000000000000000", poolUsd: 410_007 },
      { symbol: "TRX", address: "0xCE7de646e7208a4Ef112cb6ed5038FA6cC6b12e3", decimals: 6, unit: "5000000", poolUsd: 289_712 },
    ],
  },
  {
    chain: "robinhood",
    chainId: 4663,
    launchpad: "0xdFF74999Ae4B3D17ae987b9225fA9148B0B1f35E",
    rows: [
      // Coinbase's cbBTC on Robinhood Chain is NOT at the 0xcbB7... address it has elsewhere: it
      // arrived over Chainlink CCIP (burn/mint pool 0x4024...C9e7), and Chainlink's CCIP token
      // directory lists this address for chain 4663.
      { symbol: "cbBTC", address: "0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4", decimals: 8, unit: "2000", poolUsd: 1_153_701 },
    ],
  },
];

/** The exact admin call that allows a chain's pending rows, or null when it has none. */
export function ownerCall(chain: string): { to: string; from: string; signature: string; quotes: string[]; allowed: true; units: string[]; cast: string } | null {
  const c = PENDING_QUOTES.find((p) => p.chain === chain);
  if (!c || !c.rows.length) return null;
  const quotes = c.rows.map((r) => r.address);
  const units = c.rows.map((r) => r.unit);
  const signature = "setQuotes(address[],bool,uint256[])";
  return {
    to: c.launchpad,
    from: PAD_ADMIN,
    signature,
    quotes,
    allowed: true,
    units,
    cast: `cast send ${c.launchpad} "${signature}" "[${quotes.join(",")}]" true "[${units.join(",")}]" --rpc-url <${chain} rpc> --from ${PAD_ADMIN}`,
  };
}
