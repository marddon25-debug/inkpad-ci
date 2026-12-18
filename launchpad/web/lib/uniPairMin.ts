/** The instant Uni-stock buy's minimum, in USDC base units (6 dp). Its own module so a page can show it without
 *  loading the pair-buy route itself (lib/client/uniPairBuy.ts re-exports it). */
export const UNI_PAIR_MIN_USDC = 5_000_000n;
