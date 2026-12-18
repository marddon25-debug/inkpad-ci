"use client";
// Each chain of a multi-chain token has its OWN pool (its own LP): a v2 pair of the token's copy against the chain's gas
// coin, seeded at launch at the home price. Reads (price per chain, for the switcher and the keeper) and the one write a
// creator makes per chain (approve + addLiquidityETH, LP to the creator). Router/factory/wrapped-native come from the
// chain catalog (lib/chains.ts contracts.v2Router/v2Factory/weth), Robinhood from the UniWarp DEX table.
import { erc20Abi, maxUint256, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { CHAINS } from "@/lib/chains";
import { WARP_DEX } from "@/lib/client/uniWarpDex";
import { hubChain } from "@/lib/client/multichain";

export interface V2Dex { router: Address; factory: Address; wnative: Address }
const FACTORY = parseAbi(["function getPair(address,address) view returns (address)"]);
const PAIR = parseAbi(["function getReserves() view returns (uint112,uint112,uint32)", "function token0() view returns (address)"]);
const ROUTER = parseAbi(["function addLiquidityETH(address token,uint256 amountTokenDesired,uint256 amountTokenMin,uint256 amountETHMin,address to,uint256 deadline) payable returns (uint256,uint256,uint256)"]);
const isAddr = (a: unknown): a is Address => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a);

/** The v2 DEX a copy is pooled on, per chain (null = no v2 known there: that chain can hold the token, not pool it). */
export function v2DexFor(chainId: number): V2Dex | null {
  const w = WARP_DEX[chainId];
  if (w) return { router: w.router, factory: w.factory, wnative: w.wnative };
  const key = hubChain(chainId)?.key;
  const c = key ? CHAINS.find((x) => x.key === key) : undefined;
  const k = c?.contracts as { v2Router?: string; v2Factory?: string; weth?: string } | undefined;
  return k && isAddr(k.v2Router) && isAddr(k.v2Factory) && isAddr(k.weth) ? { router: k.v2Router, factory: k.v2Factory, wnative: k.weth } : null;
}

export interface PoolRead { pair: Address | null; tokenReserve: bigint; nativeReserve: bigint }
export async function readV2Pool(chainId: number, token: Address): Promise<PoolRead | null> {
  const d = v2DexFor(chainId);
  if (!d) return null;
  const pair = await readContract(wagmiConfig, { chainId, address: d.factory, abi: FACTORY, functionName: "getPair", args: [token, d.wnative] });
  if (!pair || pair === zeroAddress) return { pair: null, tokenReserve: 0n, nativeReserve: 0n };
  const [[r0, r1], t0] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: pair, abi: PAIR, functionName: "getReserves" }),
    readContract(wagmiConfig, { chainId, address: pair, abi: PAIR, functionName: "token0" }),
  ]);
  const tokenIs0 = t0.toLowerCase() === token.toLowerCase();
  return { pair, tokenReserve: tokenIs0 ? r0 : r1, nativeReserve: tokenIs0 ? r1 : r0 };
}

/** USD per token on a chain's pool, from its reserves and the gas coin's USD price (null = no pool / no price). */
export function poolPriceUsd(p: PoolRead | null, nativeUsd: number | null, decimals = 18): number | null {
  if (!p?.pair || p.tokenReserve === 0n || !nativeUsd) return null;
  return (Number(p.nativeReserve) / 1e18 / (Number(p.tokenReserve) / 10 ** decimals)) * nativeUsd;
}

/** Native amount to pair with `tokens` so the new pool opens at `priceUsd` (wei, 18 dp gas coins). */
export function nativeForPrice(tokens: bigint, decimals: number, priceUsd: number, nativeUsd: number): bigint {
  const usd = (Number(tokens) / 10 ** decimals) * priceUsd;
  return BigInt(Math.floor((usd / nativeUsd) * 1e18));
}

/** Create + seed the chain's pool: approve the copy, addLiquidityETH. LP tokens go to `account` (the creator). */
export async function seedV2Pool(p: { chainId: number; token: Address; tokens: bigint; nativeWei: bigint; account: Address; onStage?: (s: string) => void }): Promise<Hex> {
  const d = v2DexFor(p.chainId);
  if (!d) throw new Error("No v2 DEX known on this chain.");
  await ensureChain(p.chainId);
  const allowance = await readContract(wagmiConfig, { chainId: p.chainId, address: p.token, abi: erc20Abi, functionName: "allowance", args: [p.account, d.router] });
  if (allowance < p.tokens) {
    p.onStage?.("Approve in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.account, address: p.token, abi: erc20Abi, functionName: "approve", args: [d.router, maxUint256] } as Parameters<typeof writeContract>[1]);
    await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
  }
  p.onStage?.("Confirm the pool in your wallet…");
  const hash = await writeContract(wagmiConfig, {
    chainId: p.chainId, account: p.account, address: d.router, abi: ROUTER, functionName: "addLiquidityETH",
    // a brand-new pair takes the amounts as given; on an existing pair the 1% floors keep the price honest
    args: [p.token, p.tokens, (p.tokens * 99n) / 100n, (p.nativeWei * 99n) / 100n, p.account, BigInt(Math.floor(Date.now() / 1000) + 1200)],
    value: p.nativeWei,
  });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  if (rc.status !== "success") throw new Error("Seeding the pool reverted.");
  return hash;
}
