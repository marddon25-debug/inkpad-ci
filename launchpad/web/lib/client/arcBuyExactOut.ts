"use client";
// Shared exact-OUTPUT buy through UniRouter for Arc v4 launcher pools. USDC in, EXACT token out, so the dyn-fee hook
// (ArcDynFeeHookAS) takes its platform+creator fee on the UNSPECIFIED = USDC input side and the fee lands in USDC,
// never in the launch token. Every Arc v4 BUY path calls this FIRST; it returns null when UniRouter is not live for
// the chain (fastRouterFor == null, e.g. Arc today where it isn't deployed), so the caller runs its existing
// exact-INPUT path unchanged (dormant + fallback-safe). The amountOut target REUSES the caller's own exact-input quote
// (the tokens `budget` would buy), cut by slippage; maxIn = budget and UniRouter refunds the unspent input. Sells are
// untouched - their fee is already taken on the USDC output. Non-custodial: the connected wallet signs every step.
import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { fastRouterFor } from "@/lib/fastRouter/config";
import { UNI_ROUTER_ABI, launcherRouteExactOut, applySlippage } from "@/lib/fastRouter/route";

const VENUE_KEY_ABI = parseAbi([
  "function keyOf(address token) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))",
]);

/** The chain's UniRouter when it is live (deployed + configured), else null. A null means every caller keeps today's
 *  exact-input path - the single switch that makes this whole feature dormant until the owner deploys UniRouter. */
export function arcExactOutRouter(chainKey: string): Address | null {
  return fastRouterFor(chainKey);
}

export interface ExactOutBuyResult { hash: Hex; router: Address; amountOut: bigint }

/**
 * Build + send an exact-output buy, or return null when UniRouter is not live for the chain (caller falls back to its
 * exact-input path). `expectedOut` is the caller's exact-INPUT quote of `budget` (the tokens it would buy); the actual
 * amountOut is that cut by `slippageBps`, with maxIn = budget. `key` is the pool key if the caller already has it,
 * else it is read from the venue.
 */
export async function arcBuyExactOut(p: {
  chainKey: string; chainId: number; usdc: Address; token: Address; venue: Address;
  owner: Address; to: Address; budget: bigint; expectedOut: bigint; slippageBps: number; deadline: bigint;
  key?: { fee: number; tickSpacing: number; hooks: Address } | null;
  onStage?: (s: string) => void;
}): Promise<ExactOutBuyResult | null> {
  const router = fastRouterFor(p.chainKey);
  if (!router || p.expectedOut <= 0n || p.budget <= 0n) return null;
  const key = p.key ?? await readContract(wagmiConfig, { chainId: p.chainId, address: p.venue, abi: VENUE_KEY_ABI, functionName: "keyOf", args: [p.token] })
    .then((k) => ({ fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) }))
    .catch(() => null);
  if (!key) return null; // can't read the pool key -> fall back rather than sign off a guess
  const amountOut = applySlippage(p.expectedOut, p.slippageBps);
  if (amountOut <= 0n) return null;
  const e = launcherRouteExactOut({ usdc: p.usdc, token: p.token, amountOut, maxIn: p.budget, to: p.to, deadline: p.deadline, key });

  const allowance = await readContract(wagmiConfig, { chainId: p.chainId, address: p.usdc, abi: erc20Abi, functionName: "allowance", args: [p.owner, router] }).catch(() => 0n);
  if (allowance < p.budget) {
    // exactly this buy's budget, never unlimited (audit R5T-2)
    p.onStage?.("Approve this amount for UniRouter in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.owner, address: p.usdc, abi: erc20Abi, functionName: "approve", args: [router, p.budget] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    if (rc.status !== "success") throw new Error("The UniRouter approval reverted.");
  }
  p.onStage?.("Confirm the buy in your wallet…");
  const hash = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.owner, address: router, abi: UNI_ROUTER_ABI, functionName: "swapExactOut", args: [e] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash, confirmations: 1 });
  if (rc.status !== "success") throw new Error("The buy reverted (price moved past the limit, or the pool changed). Nothing was spent but gas.");
  return { hash, router, amountOut };
}
