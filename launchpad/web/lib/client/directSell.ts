// Fallback for the LIVE pad v3 routers (2026-10-16, Arc audit F-1 class): their LaunchRouter pushes the
// platform fee, the launch premium and the creator's sell tax INLINE in the quote asset. When that asset
// blocklists one of those recipients (USDC/USDT on Arc, Base, Monad, BSC; issuer-controlled stock tokens
// and USDG on Robinhood), every sell THROUGH THE ROUTER reverts while the pool itself still trades. The
// pad v3.2 contracts escrow instead (contracts 6efb0b1); the live routers cannot be changed, so the app
// offers a direct pool sell through the chain's swap layer (ArcSwapRouter) instead. That route skips the
// creator's sell tax (a v3 pool cannot levy a sell); the swap layer's own platform fee still applies.
//
// The router stays the first choice: this is only offered after the router's own simulation failed.
import { getAccount } from "wagmi/actions";
import { getAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { executeSwap, floorFrom, quoteSwap } from "@/lib/client/arcSwap";

export { RouterSellBlocked, DIRECT_SELL_NOTE, directSellEligible } from "@/lib/directSellRules";

/** Sell `amountIn` (raw token units) of `token` for `quote` directly in its pool, slippage-floored. */
export async function directPoolSellClient(
  chainKey: string,
  token: Address,
  quote: Address,
  amountIn: bigint,
  slippageBps: number,
): Promise<{ hash: `0x${string}`; amountOut: bigint; minOut: bigint }> {
  const owner = getAccount(wagmiConfig).address;
  if (!owner) throw new Error("Connect a wallet to sell.");
  const q = await quoteSwap(chainKey, token, quote, amountIn);
  const minOut = floorFrom(q.amountOut, slippageBps);
  const r = await executeSwap(chainKey, {
    tokenIn: getAddress(token),
    tokenOut: getAddress(quote),
    poolFee: q.poolFee,
    amountIn,
    minAmountOut: minOut,
    owner: getAddress(owner),
    quote: q,
  });
  return { hash: r.hash, amountOut: r.amountOut, minOut };
}
