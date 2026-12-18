// MULTI-CHAIN TOKENS: the fee a token's non-home markets charge (Starknet's UniOracleExtension, Robinhood's v4
// UniOracleHook: one model, one picker), picked by the creator at launch. Arc's own swap fee always applies (the floor: a trade here never costs less than on the home pool); the creator
// adds `buyBps`/`sellBps` on top and splits that extra with the platform (`creatorShareBps` of it to the creator). The
// contract (cairo/oracle_pool/src/oracle_ext.cairo) caps the home side + extra at 10% per side and lets the owner only
// lower it after launch. Robinhood (contracts/src/crosschain/UniOracleHook.sol `setExtraFees` before the first fill,
// `lowerExtraFees` after) collects the extra in ETH and pays it out with `claimFees`.

export interface MarketFee { buyBps: number; sellBps: number; creatorShareBps: number }
export const NO_EXTRA_FEE: MarketFee = { buyBps: 0, sellBps: 0, creatorShareBps: 5_000 };
/** Arc's fee hook caps each side at 10%: the home side + the extra may not pass it. */
export const MAX_SIDE_BPS = 1_000;

/** Why this fee can't launch, or null. `homeSideBps`: the home pool's larger side fee. */
export function marketFeeProblem(f: MarketFee, homeSideBps: number): string | null {
  const ok = (n: number) => Number.isInteger(n) && n >= 0;
  if (!ok(f.buyBps) || !ok(f.sellBps)) return "The extra fee can't be below 0 (the home pool's fee always applies): enter a percent.";
  if (!ok(f.creatorShareBps) || f.creatorShareBps > 10_000) return "The creator's share is 0-100% of the extra.";
  const room = MAX_SIDE_BPS - homeSideBps;
  if (f.buyBps > room || f.sellBps > room) return `The home fee plus the extra can't pass 10% a side (at most +${(Math.max(room, 0) / 100).toFixed(2)}% here).`;
  return null;
}

/** The constructor's ExtraFees words, in order. */
export const marketFeeWords = (f: MarketFee): bigint[] => [BigInt(f.buyBps), BigInt(f.sellBps), BigInt(f.creatorShareBps)];

/** Chains whose market charges this fee (their Hyperlane domains): Robinhood (mainnet, testnet) and Starknet. */
const MARKET_FEE_DOMAINS = new Set([4663, 46630, 358974494, 23448591]);
export const hasMarketFee = (domain: number): boolean => MARKET_FEE_DOMAINS.has(domain);
/** The constructor / setExtraFees words for Robinhood's hook: (buyBps, sellBps, creatorShareBps). */
export const hookExtraFeeArgs = (f: MarketFee): [number, number, number] => [f.buyBps, f.sellBps, f.creatorShareBps];
