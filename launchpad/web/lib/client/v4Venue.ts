// Pad v3.2 on a Uniswap-v4 chain (2026-10-16): the pad's ROUTER is a PadV4Venue, and a launch that
// graduated (or opened directly) there trades in a v4 pool carrying PadFeeHook. The venue speaks the
// LaunchRouter interface (`buy` / `sell(token, amountIn, minOut, to, deadline)`), so the app's existing
// router path executes it unchanged; what changes is how the pool is RECOGNISED (the launch's `pool` is
// the hook's address) and PRICED (Uniswap's own V4Quoter, which runs the hook, so the quote is net of
// the on-chain platform fee and creator tax).
import type { Address } from "viem";
import { getClient, readContract } from "wagmi/actions";
import { small } from "@/lib/inkpad/small";
import { wagmiConfig } from "@/lib/wagmi";
import { chainSaidNo } from "@/lib/server/chainAnswer";

/** Uniswap's V4Quoter per chain (developers.uniswap.org v4 deployments, read 2026-10-16). */
export const V4_QUOTER: Record<number, Address> = {
  130: "0x333e3c607b141b18ff6de9f258db6e77fe7491e0",
  10: "0x1f3131a13296fb91c90870043742c3cdbff1a8d7",
  8453: "0x0d5e0f971ed27fbff6c2837bf31316121532048d",
  42161: "0x3972c00f7ed4885e145823eb7c655375d275a1c5",
  137: "0xb3d5c3dfc3a7aebff71895a7191796bffc2c81b9",
  480: "0x55d235b3ff2daf7c3ede0defc9521f1d6fe6c5c0",
  196: "0x8928074ca1b241d8ec02815881c1af11e8bc5219",
  57073: "0x3972c00f7ed4885e145823eb7c655375d275a1c5",
  43114: "0xbe40675bb704506a3c2ccfb762dcfd1e979845c2",
  56: "0x9f75dd27d6664c475b90e105573e550ff69437b0",
  143: "0xa222dd357a9076d1091ed6aa2e16c9742dd26891",
  4663: "0x8dc178efb8111bb0973dd9d722ebeff267c98f94",
  999: "0x108Bfe38532C98f8Cd8D7Ab49c9dDAa3675a1c5e",
};

const poolKey = {
  type: "tuple",
  components: [
    { name: "currency0", type: "address" },
    { name: "currency1", type: "address" },
    { name: "fee", type: "uint24" },
    { name: "tickSpacing", type: "int24" },
    { name: "hooks", type: "address" },
  ],
} as const;

const venueAbi = [
  { type: "function", name: "hook", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "keyOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ ...poolKey, name: "" }] },
] as const;

const hookAbi = [
  { type: "function", name: "feeBpsOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }, { type: "uint256" }] },
] as const;

const quoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { ...poolKey, name: "poolKey" },
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }, { name: "gasEstimate", type: "uint256" }],
  },
] as const;

/** The PadFeeHook a pad's router serves, or null when the router is not a PadV4Venue (a v3
 *  LaunchRouter has no `hook()`). Cached: a deployment's wiring is fixed. */
const hookCache = new Map<string, Address | null>();
export async function venueHookOf(chainId: number, router: Address): Promise<Address | null> {
  const key = `${chainId}:${router.toLowerCase()}`;
  if (hookCache.has(key)) return hookCache.get(key)!;
  let h: Address | null = null;
  try {
    h = (await readContract(wagmiConfig, { chainId, address: router, abi: venueAbi, functionName: "hook" })) as Address;
  } catch (e) {
    if (!chainSaidNo(e)) throw e; // (a node that did not answer is no "no": kept, it left every pool token without a price for the visit)
    h = null;
  }
  hookCache.set(key, h);
  return h;
}

/** The on-chain fee a v4 trade of `token` pays (platform, creator), in bps of the swap. */
export async function v4FeeBps(chainId: number, hook: Address, token: Address): Promise<{ platform: number; creator: number }> {
  const r = (await readContract(wagmiConfig, { chainId, address: hook, abi: hookAbi, functionName: "feeBpsOf", args: [token] })) as readonly [bigint, bigint];
  return { platform: Number(r[0]), creator: Number(r[1]) };
}

/** Exact-input quote through Uniswap's V4Quoter: it runs the pool AND the hook, so the number is
 *  what the trader receives, net of the platform fee and the creator tax. */
export async function v4ExactInQuote(chainId: number, venue: Address, token: Address, tokenIn: Address, amountIn: bigint): Promise<bigint> {
  const quoter = V4_QUOTER[chainId];
  if (!quoter) throw new Error("No Uniswap v4 quoter is known for this chain.");
  const key = (await readContract(wagmiConfig, { chainId, address: venue, abi: venueAbi, functionName: "keyOf", args: [token] })) as {
    currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address;
  };
  const client = getClient(wagmiConfig, { chainId });
  if (!client) throw new Error("No RPC client for this chain.");
  const zeroForOne = key.currency0.toLowerCase() === tokenIn.toLowerCase();
  const { result } = await small(client).simulateContract({
    address: quoter,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: "0x" }],
  });
  return (result as readonly [bigint, bigint])[0];
}
