"use client";
// Trading a multi-chain token through its Uniswap v4 pool on a non-home chain (contracts/src/crosschain/UniOracleHook.sol):
// the hook is the pool's curve: home's own pool (state, tick layout, fee hook) replicated, so a swap here fills and moves
// the price exactly as on home. Price and preview come from the hook's own
// views; the swap goes through the chain's Universal Router (any wallet or aggregator can do the same) or, on testnets
// without one, v4-core's PoolSwapTest router.
import { encodeAbiParameters, encodePacked, erc20Abi, maxUint256, parseAbi, type Address, type Hex, type Log } from "viem";
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import type { OraclePoolEntry } from "@/lib/multichain/oraclePools";

const HOOK_ABI = parseAbi([
  "function displaySqrtPriceX96() view returns (uint160)",
  "function home() view returns (uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint64 mirrored, uint64 pushedAt, uint64 epoch)",
  "function fees() view returns (uint16 platformBuyBps, uint16 creatorBuyBps, uint16 platformSellBps, uint16 creatorSellBps)",
  "function extraFees() view returns (uint16 buyBps, uint16 sellBps, uint16 creatorShareBps)",
  "function limits() view returns (uint128 minFillQuote, uint128 maxFillTokens, uint128 maxFillQuote, uint128 windowTokensOut, uint128 windowQuoteOut, uint32 window, uint32 maxAge)",
  "function quoteExactIn(bool isBuy, uint256 amountIn) view returns (uint256)",
  "function paused() view returns (bool)",
]);
const UR_ABI = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const;
const PERMIT2_ABI = parseAbi([
  "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
const TEST_ROUTER_ABI = parseAbi(["function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, (bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params, (bool takeClaims,bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)"]);
const NATIVE = "0x0000000000000000000000000000000000000000" as const;
const MIN_SQRT = 4295128740n, MAX_SQRT = 1461446703485210103287273052203988822378723970341n;
// (the trader's own confirmation: a chain with sub-second blocks, so poll fast, not at the client's 4 s default)
const RECEIPT_POLL_MS = 250;
const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] } as const;

/** `tokenReserve` / `quoteReserve`: a pair whose ratio is this market's price (gas coin per token), from the pool's
 *  sqrtPrice; `buyFeeBps`/`sellFeeBps`: what a trade here pays per side (home's fee + this chain's extra, the extra
 *  shown apart). */
export interface HookState { tokenReserve: bigint; quoteReserve: bigint; buyFeeBps: number; sellFeeBps: number; extraBuyBps: number; extraSellBps: number; ageS: number; maxAge: number; paused: boolean }

/** The hook's live state: the price now (home + the fills since the last push), home's fees, how old the push is. */
export async function readHook(e: OraclePoolEntry): Promise<HookState> {
  const [s, h, f, l, paused, x] = await Promise.all([
    readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "displaySqrtPriceX96" }),
    readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "home" }),
    readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "fees" }),
    readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "limits" }),
    readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "paused" }),
    // (a hook from before the extra fee has none)
    readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "extraFees" }).catch(() => [0, 0, 0] as const),
  ]);
  // copy per wei = s^2 / 2^192, so gas coin per token = 2^96 / (s^2 / 2^96)
  return { tokenReserve: (s * s) >> 96n, quoteReserve: 1n << 96n, buyFeeBps: f[0] + f[1] + x[0], sellFeeBps: f[2] + f[3] + x[1], extraBuyBps: x[0], extraSellBps: x[1], ageS: Math.max(0, Math.floor(Date.now() / 1000) - Number(h[4])), maxAge: l[6], paused };
}

export const previewHook = (e: OraclePoolEntry, side: "buy" | "sell", amountIn: bigint) =>
  readContract(wagmiConfig, { chainId: e.chainId, address: e.pool, abi: HOOK_ABI, functionName: "quoteExactIn", args: [side === "buy", amountIn] });

const keyOf = (e: OraclePoolEntry) => ({ currency0: NATIVE as Address, currency1: e.copy, fee: 0, tickSpacing: e.tickSpacing ?? 60, hooks: e.pool });

/** One swap through the v4 pool, exact input, with `minOut`. Sells approve the router path first (Permit2 for the
 *  Universal Router). Returns the transaction hash once mined. */
export async function tradeHook(p: { e: OraclePoolEntry; account: Address; side: "buy" | "sell"; amountIn: bigint; minOut: bigint; onStage?: (s: string) => void; onConfirmed?: (logs: readonly Log[], hash: Hex) => void }): Promise<Hex> {
  const { e } = p;
  if (!e.router) throw new Error("No router is set up for this chain.");
  await ensureChain(e.chainId);
  const buy = p.side === "buy";
  const key = keyOf(e);
  const approve = async (token: Address, spender: Address) => {
    const a = await readContract(wagmiConfig, { chainId: e.chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [p.account, spender] });
    if (a >= p.amountIn) return;
    p.onStage?.("Approve in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId: e.chainId, account: p.account, address: token, abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] } as Parameters<typeof writeContract>[1]);
    await waitForTransactionReceipt(wagmiConfig, { chainId: e.chainId, hash: h, pollingInterval: RECEIPT_POLL_MS });
  };
  let hash: Hex;
  if (e.routerKind === "test") {
    if (!buy) await approve(e.copy, e.router);
    p.onStage?.("Confirm in your wallet…");
    hash = await writeContract(wagmiConfig, {
      chainId: e.chainId, account: p.account, address: e.router, abi: TEST_ROUTER_ABI, functionName: "swap", value: buy ? p.amountIn : 0n,
      args: [key, { zeroForOne: buy, amountSpecified: -p.amountIn, sqrtPriceLimitX96: buy ? MIN_SQRT : MAX_SQRT }, { takeClaims: false, settleUsingBurn: false }, "0x"],
    });
  } else {
    if (!buy) {
      await approve(e.copy, PERMIT2);
      const [amt, exp] = await readContract(wagmiConfig, { chainId: e.chainId, address: PERMIT2, abi: PERMIT2_ABI, functionName: "allowance", args: [p.account, e.copy, e.router] });
      if (amt < p.amountIn || exp < Math.floor(Date.now() / 1000) + 60) {
        p.onStage?.("Allow the router in your wallet…");
        const h = await writeContract(wagmiConfig, { chainId: e.chainId, account: p.account, address: PERMIT2, abi: PERMIT2_ABI, functionName: "approve", args: [e.copy, e.router, (1n << 160n) - 1n, Math.floor(Date.now() / 1000) + 30 * 86_400] });
        await waitForTransactionReceipt(wagmiConfig, { chainId: e.chainId, hash: h, pollingInterval: RECEIPT_POLL_MS });
      }
    }
    // V4_SWAP: SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL (the deployed v4-periphery's ExactInputSingleParams)
    const actions = encodePacked(["uint8", "uint8", "uint8"], [0x06, 0x0c, 0x0f]);
    const swapP = encodeAbiParameters([{ type: "tuple", components: [{ name: "poolKey", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] }],
      [{ poolKey: key, zeroForOne: buy, amountIn: p.amountIn, amountOutMinimum: p.minOut, hookData: "0x" }]);
    const [cin, cout] = buy ? [key.currency0, key.currency1] : [key.currency1, key.currency0];
    const settle = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cin, p.amountIn]);
    const take = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cout, p.minOut]);
    const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, [swapP, settle, take]]);
    p.onStage?.("Confirm in your wallet…");
    hash = await writeContract(wagmiConfig, { chainId: e.chainId, account: p.account, address: e.router, abi: UR_ABI, functionName: "execute", args: ["0x10", [input], BigInt(Math.floor(Date.now() / 1000) + 120)], value: buy ? p.amountIn : 0n });
  }
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: e.chainId, hash, pollingInterval: RECEIPT_POLL_MS });
  if (rc.status !== "success") throw new Error("The swap reverted (the price moved or the pool refused it): try again.");
  p.onConfirmed?.(rc.logs, hash);
  return hash;
}
