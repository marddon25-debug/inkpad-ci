// Starknet MAINNET: the audited contracts UniPad builds on. Nothing here is ours: tokens are the
// OpenZeppelin ERC20 preset deployed through the Universal Deployer, liquidity is Ekubo, routing
// is AVNU. Every address was read from mainnet (getClassAt / ABI) on 2026-10-10.

// (the alias, not "./feeSchedule": tests that load this file through scripts/alias-hook.mjs resolve only "@/...")
import { STARKPAD_FEES } from "@/lib/starknet/feeSchedule";

export const SN_CHAIN_ID = "SN_MAIN";
export const VOYAGER = "https://voyager.online";

/** OpenZeppelin Universal Deployer (Cairo 1): deploy_contract(class_hash, salt, not_from_zero, calldata). */
export const UDC = "0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125";
/** OpenZeppelin Contracts for Cairo 2.0.0 ERC20Upgradeable preset, declared on mainnet.
 *  Constructor: (name ByteArray, symbol ByteArray, fixed_supply u256, recipient, owner).
 *  Its only privileged power is `upgrade`, held by `owner`; launches renounce it in the same
 *  transaction, so the token can never change. */
export const OZ_ERC20_CLASS = "0x05ae0a6a994b2145a80c31fb3cd46f7150d984de8e104becdebe481d7724daf3";

export const EKUBO = {
  core: "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b",
  positions: "0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067",
  /** ERC-721 of Ekubo positions; `get_next_token_id` predicts the id a mint will get. */
  positionsNft: "0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30",
  router: "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e",
} as const;

/** Where launch LP positions go: an address nobody can ever deploy an account at (it is not the
 *  output of the address hash), so the position, and the liquidity in it, can never be withdrawn. */
export const LP_LOCK_ADDRESS = "0x000000000000000000000000000000000000000000000000000000000000dead";

/** STARKPad's swap fee on Starknet, bps, on swaps, bundles and a direct launch's opening buy: the fee schedule's
 *  (lib/starknet/feeSchedule.ts: 1% today, 0.3% with NEXT_PUBLIC_STARKPAD_FEES_V2). The server's rate
 *  (lib/server/starknet/fees.ts, STARKPAD_SWAP_FEE_BPS) is this number. */
export const SN_SWAP_FEE_BPS = STARKPAD_FEES.swapBps;
/** The fee on top of an at-launch bundle and a Bulk buy on the curve, bps: the swap fee today, 0.5% with the V2 schedule. */
export const SN_LAUNCH_BUNDLE_FEE_BPS = STARKPAD_FEES.launchBundleBps ?? SN_SWAP_FEE_BPS;
/** The bundle page's (multi-wallet desk) fee on each wallet's buy and sell, bps: 3% today, 0.5% with the V2 schedule. */
export const SN_DESK_BUNDLE_FEE_BPS = STARKPAD_FEES.deskBundleBps;
/** The pool tier a direct launch opens with unless the creator picks the other: 1% today, 0.3% with the V2 schedule. */
export const DEFAULT_LAUNCH_TIER = STARKPAD_FEES.defaultTier;

/** Ekubo's 1% fee tier (0.01 * 2^128) with its usual tick spacing (about 2% per step). */
export const LAUNCH_FEE = 3402823669209384634633746074317682114n;
export const LAUNCH_TICK_SPACING = 19802;
/** Pool tiers a launch can open with: 1% (default) or the cheaper 0.3% Starknet memecoins
 *  also trade on (tick spacing 5982, about 0.6% per step). Read from live Ekubo pools. */
export const LAUNCH_TIERS = {
  "1": { fee: LAUNCH_FEE, tickSpacing: LAUNCH_TICK_SPACING, pct: 1 },
  "0.3": { fee: 1020847100762815390390123822295304634n, tickSpacing: 5982, pct: 0.3 },
} as const;
export type LaunchTier = keyof typeof LAUNCH_TIERS;
/** A creator's tax, charged inside the pool fee (the EVM launcher's caps): memes up to 2%,
 *  utility tokens up to 6%; up to half of the tax's token side burned. */
export const MEME_TAX_CAP_BPS = 200;
export const UTILITY_TAX_CAP_BPS = 600;
export const MAX_TAX_BURN_BPS = 5000;
/** A launch pool's fee and tick spacing: the tier's own, or tier + tax (+ STARKPad's on-chain
 *  platform fee, fee-locker launches) with a spacing of about twice the fee per step (as Ekubo's
 *  own tiers: 1% -> 19802, 0.3% -> 5982). The fee-locker contract checks the same sum. */
export function launchFeeKey(tier: LaunchTier, taxBps = 0, platformBps = 0): { fee: bigint; tickSpacing: number } {
  const t = LAUNCH_TIERS[tier];
  if (!taxBps && !platformBps) return { fee: t.fee, tickSpacing: t.tickSpacing };
  const totalBps = t.pct * 100 + taxBps + platformBps;
  return { fee: t.fee + (BigInt(taxBps) << 128n) / 10000n + (BigInt(platformBps) << 128n) / 10000n, tickSpacing: Math.round(Math.log(1 + (2 * totalBps) / 10000) / Math.log(1.000001)) };
}
/** STARKPad's on-chain platform fee (fee-locker launches, curve pad v2): at most 6% of every trade,
 *  fixed per launch (the platform may only lower it). */
export const MAX_ONCHAIN_PLATFORM_FEE_BPS = 600;
export const DEFAULT_ONCHAIN_PLATFORM_FEE_BPS = STARKPAD_FEES.onchainPlatform.defaultBps;
export const tierOf = (fee: bigint, tickSpacing: number): LaunchTier | null =>
  (Object.keys(LAUNCH_TIERS) as LaunchTier[]).find((k) => LAUNCH_TIERS[k].fee === fee && LAUNCH_TIERS[k].tickSpacing === tickSpacing) ?? null;
/** Ekubo ticks are powers of 1.000001; the largest usable tick magnitude. */
export const MAX_TICK = 88722883;
/** Swap price limits (sqrt ratio, X128) at the tick bounds: "no limit" in either direction. */
export const MIN_SQRT_RATIO = 18447191164202170524n;
export const MAX_SQRT_RATIO = 6276949602062853172742588666607187473671941430179807625216n;

/** Smallest starting market cap a launch may have (USD): the same floor as every UniPad launch.
 *  With single-sided liquidity the pool's starting depth equals the pooled tokens' value. */
export const MIN_START_MCAP_USD = 1_000;
/** The platform owner's own launches may open lower (and pool less, and buy more): theirs alone. */
export const OWNER_MIN_START_MCAP_USD = 100;
/** A creator's opening buy: at most this share of the supply (the platform owner: no cap). */
export const MAX_DEV_BUY_PCT = 5;
export const LAUNCH_SUPPLY_DECIMALS = 18;

export interface SnToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
}

export const STRK: SnToken = { address: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", symbol: "STRK", name: "Starknet", decimals: 18 };
export const ETH: SnToken = { address: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", symbol: "ETH", name: "Ether", decimals: 18 };
/** Circle's native USDC. The bridged one (USDC.e) is listed separately and labelled. */
export const USDC: SnToken = { address: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", symbol: "USDC", name: "USD Coin", decimals: 6 };
export const USDC_E: SnToken = { address: "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", symbol: "USDC.e", name: "USD Coin (bridged, legacy)", decimals: 6 };
export const USDT: SnToken = { address: "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", symbol: "USDT", name: "Tether USD", decimals: 6 };
export const WBTC: SnToken = { address: "0x03fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac", symbol: "WBTC", name: "Wrapped BTC", decimals: 8 };

/** Tokens the portfolio always reads, and the swap picker offers first. */
export const CORE_TOKENS: SnToken[] = [STRK, ETH, USDC, USDT, WBTC, USDC_E];
const T = (address: string, symbol: string, name: string, decimals: number): SnToken => ({ address: "0x" + BigInt(address).toString(16).padStart(64, "0"), symbol, name, decimals });
/** What a launch can be paired with: STRK and USDC, then the verified majors on Starknet with a
 *  real market to price them (there are no verified tokenized stocks on Starknet; the "stock"
 *  tokens listed there are unverified). LBTC and LORDS were dropped: too thin to price. */
export const LAUNCH_QUOTES: SnToken[] = [
  STRK, USDC, ETH, USDT, WBTC,
  T("0x787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135", "strkBTC", "strkBTC", 8),
  T("0x4daa17763b286d1e59b97c283c0b8c949994c361e426a28f743c67bdfe9a32f", "tBTC", "Starknet tBTC", 18),
  T("0x593e034dda23eea82d2ba9a30960ed42cf4a01502cc2351dc9b9881f9931a68", "SolvBTC", "Solv BTC", 18),
  T("0x57912720381af14b0e5c87aa4718ed5e527eab60b3801ebf702ab09139e38b", "wstETH", "Wrapped Staked Ether", 18),
  T("0x28d709c875c0ceac3dce7065bec5328186dc89fe254527084d1689910954b0a", "xSTRK", "Endur xSTRK", 18),
  T("0x75afe6402ad5a5c20dd25e10ec3b3986acaa647b77e4ae24b0cbc9a54a27a87", "EKUBO", "Ekubo Protocol", 18),
  T("0x5ce53b9b68fb8e9ecab9283a96d97948914733fd6ed8d9a53a276a419497841", "ZEC", "Zcash", 8),
  // Added 2026-10-16. Both are on StarkGate's own bridged-token list (starknet-io/starknet-addresses)
  // and CoinGecko's Starknet list; read on chain: DAI symbol "DAI" / 18, USDC.e symbol "USDC" / 6.
  // Ekubo's quoter filled $5k of DAI and $20k of USDC.e each way against USDC within 0.5%.
  // DAI is StarkGate's DAI v2 (0x0574...), not the retired v1 at 0x00da...
  T("0x05574eb6b8789a91466f902c380d978e472db68170ff82a5b650b95a58ddf4ad", "DAI", "Dai Stablecoin", 18),
  USDC_E,
];

/** Launch assets beyond the core tokens: always priced as extra quotes when reading a token's market. */
export const EXTRA_QUOTES: SnToken[] = LAUNCH_QUOTES.filter((q) => !CORE_TOKENS.some((c) => c.address === q.address));

export const voyager = (kind: "tx" | "contract", id: string) => `${VOYAGER}/${kind}/${id}`;
