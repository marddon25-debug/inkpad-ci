"use client";
// Making a bridged UniPad token TRADEABLE on Robinhood Chain and BNB Chain: its first pool (a v2 pair against the
// chain's gas coin - Uniswap v2 on Robinhood, PancakeSwap v2 on BNB Chain: one approve + one addLiquidityETH creates
// and seeds it), priced to match the token's Arc price, then market trades routed by KyberSwap's aggregator, which
// covers both chains and finds the pair on its own. LP tokens go to the wallet that adds the liquidity.
import { erc20Abi, maxUint256, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { readContract, sendTransaction, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { withBase } from "@/lib/basePath";

export const WARP_DEX: Record<number, { name: string; router: Address; factory: Address; wnative: Address; native: string; wrapped: string; kyber: string; dexUrl: (t: string) => string }> = {
  4663: {
    name: "Uniswap v2", router: "0x89e5db8b5aa49aa85ac63f691524311aeb649eba", factory: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f",
    wnative: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", native: "ETH", wrapped: "WETH", kyber: "robinhood",
    dexUrl: (t) => `https://robinhoodchain.blockscout.com/token/${t}`,
  },
  56: {
    name: "PancakeSwap v2", router: "0x10ED43C718714eb63d5aA57B78B54704E256024E", factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73",
    wnative: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", native: "BNB", wrapped: "WBNB", kyber: "bsc",
    dexUrl: (t) => `https://pancakeswap.finance/swap?chain=bsc&outputCurrency=${t}`,
  },
};

const FACTORY = parseAbi(["function getPair(address,address) view returns (address)"]);
const PAIR = parseAbi(["function getReserves() view returns (uint112,uint112,uint32)", "function token0() view returns (address)"]);
const ROUTER = parseAbi(["function addLiquidityETH(address token,uint256 amountTokenDesired,uint256 amountTokenMin,uint256 amountETHMin,address to,uint256 deadline) payable returns (uint256,uint256,uint256)"]);
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

export interface PoolInfo { pair: Address | null; tokenReserve: bigint; nativeReserve: bigint; priceNative: number }

/** The token's v2 pair against the gas coin on `chainId` (null pair = none yet). */
export async function readPool(chainId: number, token: Address): Promise<PoolInfo> {
  const d = WARP_DEX[chainId];
  const pair = await readContract(wagmiConfig, { chainId, address: d.factory, abi: FACTORY, functionName: "getPair", args: [token, d.wnative] });
  if (!pair || pair === zeroAddress) return { pair: null, tokenReserve: 0n, nativeReserve: 0n, priceNative: 0 };
  const [[r0, r1], t0] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: pair, abi: PAIR, functionName: "getReserves" }),
    readContract(wagmiConfig, { chainId, address: pair, abi: PAIR, functionName: "token0" }),
  ]);
  const tokenIs0 = t0.toLowerCase() === token.toLowerCase();
  const tokenReserve = tokenIs0 ? r0 : r1, nativeReserve = tokenIs0 ? r1 : r0;
  return { pair, tokenReserve, nativeReserve, priceNative: tokenReserve > 0n ? Number(nativeReserve) / Number(tokenReserve) : 0 };
}

/** USD per whole gas coin (ETH on Robinhood, BNB on BNB Chain), from this site's price endpoint. */
export async function nativeUsd(chainId: number): Promise<number> {
  const r = await fetch(withBase(`/api/dev/price?symbol=${WARP_DEX[chainId].wrapped}`)).then((x) => x.json()).catch(() => null);
  return Number(r?.usd) || 0;
}

/** Create + seed the pair: `tokens` of the bridged token and `native` wei of the gas coin, LP to `account`. */
export async function addLiquidity(chainId: number, token: Address, tokens: bigint, native: bigint, account: Address, onStage?: (s: string) => void): Promise<Hex> {
  const d = WARP_DEX[chainId];
  await ensureChain(chainId);
  const allowance = await readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [account, d.router] });
  if (allowance < tokens) {
    onStage?.("Approve in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId, account, address: token, abi: erc20Abi, functionName: "approve", args: [d.router, maxUint256] } as Parameters<typeof writeContract>[1]);
    await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
  }
  onStage?.("Confirm the pool in your wallet…");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  // A fresh pair takes the amounts as given; an existing one is topped up at its own price (1% slack each side).
  const hash = await writeContract(wagmiConfig, {
    chainId, account, address: d.router, abi: ROUTER, functionName: "addLiquidityETH",
    args: [token, tokens, (tokens * 99n) / 100n, (native * 99n) / 100n, account, deadline], value: native,
  } as unknown as Parameters<typeof writeContract>[1]);
  onStage?.("Creating the pool…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error("Adding liquidity reverted.");
  return hash;
}

/** Market buy (native in) or sell (token in) through KyberSwap on `chainId`. Returns the tx hash and quoted output. */
export async function kyberTrade(p: { chainId: number; token: Address; side: "buy" | "sell"; amountIn: bigint; account: Address; slipBps: number; onStage?: (s: string) => void }): Promise<{ hash: Hex; out: bigint }> {
  const d = WARP_DEX[p.chainId];
  const base = `https://aggregator-api.kyberswap.com/${d.kyber}/api/v1`;
  const hdr = { "x-client-id": "unipad", accept: "application/json" };
  const tokenIn = p.side === "buy" ? NATIVE : p.token, tokenOut = p.side === "buy" ? p.token : NATIVE;
  await ensureChain(p.chainId);
  p.onStage?.("Finding the best route…");
  const q = await fetch(`${base}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${p.amountIn}`, { headers: hdr }).then((r) => r.json());
  const summary = q?.data?.routeSummary;
  if (!summary) throw new Error("No route yet - the pool may still be indexing; try again in a minute.");
  const b = await fetch(`${base}/route/build`, { method: "POST", headers: { ...hdr, "content-type": "application/json" }, body: JSON.stringify({ routeSummary: summary, sender: p.account, recipient: p.account, slippageTolerance: p.slipBps }) }).then((r) => r.json());
  const tx = b?.data;
  if (!tx?.data || !tx?.routerAddress) throw new Error(b?.message || "Could not build the trade.");
  if (p.side === "sell") {
    const allowance = await readContract(wagmiConfig, { chainId: p.chainId, address: p.token, abi: erc20Abi, functionName: "allowance", args: [p.account, tx.routerAddress] });
    if (allowance < p.amountIn) {
      p.onStage?.("Approve in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.account, address: p.token, abi: erc20Abi, functionName: "approve", args: [tx.routerAddress, maxUint256] } as Parameters<typeof writeContract>[1]);
      await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    }
  }
  p.onStage?.("Confirm in your wallet…");
  const hash = await sendTransaction(wagmiConfig, { chainId: p.chainId, account: p.account, to: tx.routerAddress, data: tx.data, value: p.side === "buy" ? p.amountIn : 0n } as Parameters<typeof sendTransaction>[1]);
  p.onStage?.("Waiting for the trade…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  if (rc.status !== "success") throw new Error("The trade reverted.");
  return { hash, out: BigInt(summary.amountOut ?? 0) };
}
