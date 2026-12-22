// A pool token bought or sold in ONE confirmation, carried by Uniswap's own router on Ink. No contract of ours is in it.
//   buy   ETH in, wrapped inside the router; the site's fee; the pool; the tokens go to the buyer. Nothing to wrap or allow.
//   sell  the tokens, allowed once per token; the pool; the site's fee; ETH goes to the seller. Nothing to unwrap.
// The same pool, the same fees to the same wallets and the same amounts, to the last unit, as the pad's fee router, which
// asks three times for a buy paid in ETH (both simulated side by side on Ink mainnet, 2026-12-22).
// Pure: it only encodes. The wallet's side is oneStepClient.ts. Tested in scripts/inkpad-onestep.test.mjs.
import { encodeAbiParameters, encodeFunctionData, type Address, type Hex } from "viem";

/** Uniswap's Universal Router and Permit2 on Ink (developers.uniswap.org, v4 deployments). */
export const UNI_ROUTER: Address = "0x112908daC86e20e7241B0927479Ea3Bf935d1fa0";
export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const UNI_ROUTER_ABI = [
  { type: "function", name: "execute", stateMutability: "payable", inputs: [{ name: "commands", type: "bytes" }, { name: "inputs", type: "bytes[]" }, { name: "deadline", type: "uint256" }], outputs: [] },
  { type: "function", name: "poolManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "error", name: "ExecutionFailed", inputs: [{ name: "commandIndex", type: "uint256" }, { name: "message", type: "bytes" }] },
  { type: "error", name: "V4TooLittleReceived", inputs: [{ name: "minAmountOutReceived", type: "uint256" }, { name: "amountReceived", type: "uint256" }] },
  { type: "error", name: "InsufficientETH", inputs: [] },
  { type: "error", name: "TransactionDeadlinePassed", inputs: [] },
] as const;
export const PERMIT2_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "spender", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }], outputs: [] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "token", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }] },
] as const;

export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
/** The site's fee as the pad's fee router states it on chain: the rate and the wallet it is paid to. */
export interface SiteFee { bps: number; recipient: Address }
export interface OneStep { key: PoolKey; token: Address; weth: Address; /** a buy: the ETH paid; a sell: the tokens sold */ amount: bigint; /** what must arrive, after every fee */ minOut: bigint; fee: SiteFee; deadline: bigint }

const KEY = [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] as const;
const SWAP_IN = [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: KEY }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] }] as const;
const ADDR_UINT = [{ type: "address" }, { type: "uint256" }] as const;
const ADDR_ADDR_UINT = [{ type: "address" }, { type: "address" }, { type: "uint256" }] as const;
const ADDR_UINT_BOOL = [{ type: "address" }, { type: "uint256" }, { type: "bool" }] as const;
// the router's commands, and the actions of its v4 command
const PORTION = "06", WRAP = "0b", UNWRAP = "0c", V4 = "10";
const SWAP = "06", SETTLE = "0b", TAKE = "0e";
// its own words: "whoever called", "the router itself", "all it holds", "all that is open"
const CALLER: Address = "0x0000000000000000000000000000000000000001", ITSELF: Address = "0x0000000000000000000000000000000000000002";
const HELD = 1n << 255n, OPEN = 0n;
type Part = readonly [code: string, input: Hex];

const v4 = (parts: readonly Part[]): Hex => encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [`0x${parts.map((p) => p[0]).join("")}`, parts.map((p) => p[1])]);
const execute = (parts: readonly Part[], deadline: bigint): Hex =>
  encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "execute", args: [`0x${parts.map((p) => p[0]).join("")}`, parts.map((p) => p[1]), deadline] });
const swap = (s: OneStep, coin: Address, amountIn: bigint, min: bigint): Part => {
  if (s.amount <= 0n || s.amount >= 1n << 127n || s.minOut <= 0n) throw new Error("This amount cannot be traded.");
  const zeroForOne = s.key.currency0.toLowerCase() === coin.toLowerCase();
  if (!zeroForOne && s.key.currency1.toLowerCase() !== coin.toLowerCase()) throw new Error("This pool does not hold that coin.");
  return [SWAP, encodeAbiParameters(SWAP_IN, [{ poolKey: s.key, zeroForOne, amountIn, amountOutMinimum: min, hookData: "0x" }])];
};
const cut = (s: OneStep): Part[] => (s.fee.bps > 0 ? [[PORTION, encodeAbiParameters(ADDR_ADDR_UINT, [s.weth, s.fee.recipient, BigInt(s.fee.bps)])]] : []);

/** The site's fee on an amount, rounded down as both routers do. */
export const siteFee = (gross: bigint, bps: number): bigint => (gross * BigInt(bps)) / 10_000n;

/** ETH in, tokens out. Sent with `value` = `amount`. */
export function buyCall(s: OneStep): Hex {
  return execute([
    [WRAP, encodeAbiParameters(ADDR_UINT, [ITSELF, s.amount])],
    ...cut(s),
    [V4, v4([[SETTLE, encodeAbiParameters(ADDR_UINT_BOOL, [s.weth, HELD, false])], swap(s, s.weth, OPEN, s.minOut), [TAKE, encodeAbiParameters(ADDR_ADDR_UINT, [s.token, CALLER, OPEN])]])],
  ], s.deadline);
}

/** Tokens in, ETH out: the floor is checked on what is left after the fee, as it is paid out. */
export function sellCall(s: OneStep): Hex {
  return execute([
    [V4, v4([swap(s, s.token, s.amount, 0n), [SETTLE, encodeAbiParameters(ADDR_UINT_BOOL, [s.token, OPEN, true])], [TAKE, encodeAbiParameters(ADDR_ADDR_UINT, [s.weth, ITSELF, OPEN])]])],
    ...cut(s),
    [UNWRAP, encodeAbiParameters(ADDR_UINT, [CALLER, s.minOut])],
  ], s.deadline);
}

/** How long a token's selling stays allowed (as Uniswap's own app asks). */
export const ALLOW_SECONDS = 30 * 86_400;
export const ALLOW_MAX = (1n << 160n) - 1n;
/** What a sell still has to be allowed: the token to Permit2 (once), and Permit2 to the router (every 30 days). */
export function allowsNeeded(has: { toPermit2: bigint; toRouter: bigint; until: number }, amount: bigint, now: number): { token: boolean; router: boolean } {
  return { token: has.toPermit2 < amount, router: has.toRouter < amount || has.until < now + 300 };
}
