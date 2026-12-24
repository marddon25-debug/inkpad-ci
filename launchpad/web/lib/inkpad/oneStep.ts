// Uniswap's contracts on Ink that the site's trades go through, and what they are called with. No contract of ours is in them.
//   UNI_ROUTER   the Universal Router: wraps, trades through the pools one after another, pays out, in one transaction.
//   SWAP_PROXY   takes the seller's tokens to the router and calls it: a token is allowed once, and the sale is one
//                confirmation from then on. It takes only from whoever calls it, so what is allowed to it is nobody else's.
//   PERMIT2      the older way of allowing: the token to Permit2 once, and the router in it every 30 days. For wallets that
//                have given both already, and for the few tokens that do not let the contract above move them.
// Only words and figures, no code that asks a chain. The bytes are made in swap/route.ts.
import type { Address } from "viem";

/** developers.uniswap.org: v4 deployments, and the page on trading without Permit2, which names this SWAP_PROXY for Ink. */
export const UNI_ROUTER: Address = "0x112908daC86e20e7241B0927479Ea3Bf935d1fa0";
export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const SWAP_PROXY: Address = "0x0000000085E102724e78eCd2F45DC9cA239Affad";
export const UNI_ROUTER_ABI = [
  { type: "function", name: "execute", stateMutability: "payable", inputs: [{ name: "commands", type: "bytes" }, { name: "inputs", type: "bytes[]" }, { name: "deadline", type: "uint256" }], outputs: [] },
  { type: "function", name: "poolManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "error", name: "ExecutionFailed", inputs: [{ name: "commandIndex", type: "uint256" }, { name: "message", type: "bytes" }] },
  { type: "error", name: "V4TooLittleReceived", inputs: [{ name: "minAmountOutReceived", type: "uint256" }, { name: "amountReceived", type: "uint256" }] },
  { type: "error", name: "InsufficientETH", inputs: [] },
  { type: "error", name: "TransactionDeadlinePassed", inputs: [] },
] as const;
export const SWAP_PROXY_ABI = [
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "router", type: "address" }, { name: "token", type: "address" }, { name: "amount", type: "uint256" }, { name: "commands", type: "bytes" }, { name: "inputs", type: "bytes[]" }, { name: "deadline", type: "uint256" }], outputs: [] },
] as const;
export const PERMIT2_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "spender", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }], outputs: [] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "token", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }] },
] as const;

export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
/** The site's fee as the pad's fee router states it on chain: the rate and the wallet it is paid to. */
export interface SiteFee { bps: number; recipient: Address }

/** The site's fee on an amount, rounded down as the router does. */
export const siteFee = (gross: bigint, bps: number): bigint => (gross * BigInt(bps)) / 10_000n;

/** How long the router stays allowed in Permit2 (as Uniswap's own app asks). */
export const ALLOW_SECONDS = 30 * 86_400;
export const ALLOW_MAX = (1n << 160n) - 1n;
