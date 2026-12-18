"use client";
// Buy an Arc launcher token (AS / Dyn / Uni-stock Pair) with an exact amount of its pool's quote, through the token's
// own PadV4Venue (and its PadFeeRouter when wired, the same path ArcVenueTrade signs). Used by the one-click
// USDC -> Uni stock -> token buy (lib/client/uniPairBuy.ts) for tokens a Pair launch opened against a Uni stock.
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, type Address, type Hex } from "viem";
import { getAccount, readContract, simulateContract, switchChain } from "wagmi/actions";
import { sendBatch, type BatchCall } from "@/lib/client/batchCalls";
import { SWAP_DEADLINE_S } from "@/lib/autoSlippage";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { arcTokenLauncher } from "@/lib/client/arcTokenLauncher";
import { ARC_V4_VENUE_ABI } from "@/lib/client/arcV4Launch";

const VENUE_ABI = [
  { type: "function", name: "feeRouter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "quoteOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] },
] as const;
const ROUTER_ABI = [
  { type: "function", name: "v4Buy", stateMutability: "nonpayable", inputs: [{ name: "venue", type: "address" }, { name: "token", type: "address" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "to", type: "address" }, { name: "deadline", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "v4Sell", stateMutability: "nonpayable", inputs: [{ name: "venue", type: "address" }, { name: "token", type: "address" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "to", type: "address" }, { name: "deadline", type: "uint256" }], outputs: [{ type: "uint256" }] },
] as const;
const ZERO = /^0x0{40}$/i;

/** True when `token` was launched by one of this build's Arc launchers. */
export async function isArcLauncherToken(token: string): Promise<boolean> {
  return !!(await arcTokenLauncher(token).catch(() => null));
}

const KEY_T = [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] as const;
const KEY_ABI = [{ type: "function", name: "keyOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: KEY_T }] }] as const;
const FEE_ABI = [{ type: "function", name: "appFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] }] as const;
const V4_QUOTER: Address = "0x8dc178efb8111bb0973dd9d722ebeff267c98f94";
const V4Q_ABI = [{ type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable", inputs: [{ name: "params", type: "tuple", components: [{ name: "poolKey", type: "tuple", components: KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "exactAmount", type: "uint128" }, { name: "hookData", type: "bytes" }] }], outputs: [{ name: "amountOut", type: "uint256" }, { name: "gasEstimate", type: "uint256" }] }] as const;

/** What a venue trade pays, with no wallet: the V4Quoter on the venue's own pool (the hook's fees and taxes are in the
 *  number) less the venue router's on-chain app fee - off the input on a buy, off the output on a sell. A pool that
 *  can't fill (e.g. a sell into a pool nobody has bought from yet: no quote asset in it) throws NoLiquidity. */
export class NoLiquidity extends Error {}
export async function quoteVenue(p: { token: string; side: "buy" | "sell"; amountIn: bigint }): Promise<{ out: bigint; quote: Address; feeBps: number }> {
  const chainId = ARC_MAINNET_CHAIN_ID;
  const tkn = getAddress(p.token);
  const owner = await arcTokenLauncher(tkn);
  if (!owner) throw new Error("This token is not an Arc launch.");
  const venue = owner.venue;
  const rd = <T,>(address: Address, abi: unknown, functionName: string, args: readonly unknown[] = []) =>
    readContract(wagmiConfig, { chainId, address, abi, functionName, args } as never) as Promise<T>;
  const [q, fr, key] = await Promise.all([
    rd<Address>(venue, VENUE_ABI, "quoteOf", [tkn]),
    rd<Address>(venue, VENUE_ABI, "feeRouter").catch(() => null),
    rd<{ currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }>(venue, KEY_ABI, "keyOf", [tkn]),
  ]);
  const quote = getAddress(q);
  const router = fr && !ZERO.test(fr) ? getAddress(fr) : null;
  const feeBps = router ? Number(await rd<number>(router, FEE_ABI, "appFeeBps")) : 0;
  const buy = p.side === "buy";
  const tin = buy ? quote : tkn;
  const poolIn = buy ? p.amountIn - (p.amountIn * BigInt(feeBps)) / 10_000n : p.amountIn;
  let poolOut: bigint;
  try {
    [poolOut] = await rd<readonly [bigint, bigint]>(V4_QUOTER, V4Q_ABI, "quoteExactInputSingle", [{ poolKey: key, zeroForOne: getAddress(key.currency0) === tin, exactAmount: poolIn, hookData: "0x" }]);
  } catch (e) {
    const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "");
    // a sell into a pool whose price sits at the top of its range: there is none of the quote asset left in range to
    // pay a seller (measured 2026-11-02 on the live Uni-stock pair pools: tick 887271, every sell size reverts)
    if (/revert/i.test(m)) throw new NoLiquidity(buy ? "The pool can't fill this buy right now." : "The pool has nothing left to pay sellers right now, so this sale can't fill. It can once someone buys.");
    throw e;
  }
  if (poolOut <= 0n) throw new NoLiquidity("The pool can't fill this trade.");
  return { out: buy ? poolOut : poolOut - (poolOut * BigInt(feeBps)) / 10_000n, quote, feeBps };
}

export interface VenueTradePlan {
  /** approve (only when short) + the trade, in order: ONE prompt on a wallet that batches */
  calls: BatchCall[];
  /** expected output (net of the router's fee) and the floor the trade enforces */
  out: bigint;
  minOut: bigint;
  quote: Address;
  me: Address;
}

/** The calls of one venue trade, priced before anything is signed: simulated when the allowance is already there,
 *  else from the V4Quoter on the venue's own pool (hook fees included) less the router's on-chain app fee - so the
 *  approval can ride in the same batch instead of being a prompt of its own. */
export async function planVenueTrade(p: { token: string; side: "buy" | "sell"; amountIn: bigint; slippageBps?: number; quote?: Address; minOut?: bigint }): Promise<VenueTradePlan> {
  const chainId = ARC_MAINNET_CHAIN_ID;
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect a wallet.");
  const me = getAddress(acct.address);
  if (acct.chainId !== chainId && acct.connector) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const tkn = getAddress(p.token);
  const owner = await arcTokenLauncher(tkn);
  if (!owner) throw new Error("This token is not an Arc launch.");
  const venue = owner.venue;
  const rd = <T,>(address: Address, abi: unknown, functionName: string, args: readonly unknown[] = []) =>
    readContract(wagmiConfig, { chainId, address, abi, functionName, args } as never) as Promise<T>;
  const [q, fr] = await Promise.all([rd<Address>(venue, VENUE_ABI, "quoteOf", [tkn]), rd<Address>(venue, VENUE_ABI, "feeRouter").catch(() => null)]);
  const quote = getAddress(q);
  if (p.quote && getAddress(p.quote) !== quote) throw new Error("This token's pool is not quoted in that asset.");
  const router = fr && !ZERO.test(fr) ? getAddress(fr) : null;
  const buy = p.side === "buy";
  const tin = buy ? quote : tkn;
  // router buys spend the quote through the ROUTER; every sell is pulled by the VENUE (the router never holds tokens)
  const spender: Address = router && buy ? router : venue;
  const allowance = await rd<bigint>(tin, erc20Abi, "allowance", [me, spender]);
  const dl = BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_S);
  const slip = BigInt(Math.min(Math.max(p.slippageBps ?? 300, 0), 5_000));
  const trade = (minOut: bigint): BatchCall => router
    ? { to: router, data: encodeFunctionData({ abi: ROUTER_ABI, functionName: buy ? "v4Buy" : "v4Sell", args: [venue, tkn, p.amountIn, minOut, me, dl] }) }
    : { to: venue, data: encodeFunctionData({ abi: ARC_V4_VENUE_ABI, functionName: buy ? "buy" : "sell", args: [tkn, p.amountIn, minOut, me, dl] } as never) };
  let out: bigint;
  if (allowance >= p.amountIn) {
    const req = router
      ? { chainId, account: me, address: router, abi: ROUTER_ABI, functionName: buy ? "v4Buy" : "v4Sell", args: [venue, tkn, p.amountIn, 0n, me, dl] }
      : { chainId, account: me, address: venue, abi: ARC_V4_VENUE_ABI, functionName: buy ? "buy" : "sell", args: [tkn, p.amountIn, 0n, me, dl] };
    const sim = (await simulateContract(wagmiConfig, req as never)) as unknown as { result: bigint };
    out = sim.result;
  } else {
    const [key, feeBps] = await Promise.all([
      rd<{ currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }>(venue, KEY_ABI, "keyOf", [tkn]),
      router ? rd<number>(router, FEE_ABI, "appFeeBps").then(Number) : Promise.resolve(0),
    ]);
    // the router's fee: off the quote in on a buy, off the quote out on a sell
    const poolIn = buy ? p.amountIn - (p.amountIn * BigInt(feeBps)) / 10_000n : p.amountIn;
    const [poolOut] = await rd<readonly [bigint, bigint]>(V4_QUOTER, V4Q_ABI, "quoteExactInputSingle", [{ poolKey: key, zeroForOne: getAddress(key.currency0) === tin, exactAmount: poolIn, hookData: "0x" }]);
    out = buy ? poolOut : poolOut - (poolOut * BigInt(feeBps)) / 10_000n;
  }
  if (out <= 0n) throw new Error("No output for this trade right now.");
  const minOut = p.minOut ?? (out * (10_000n - slip)) / 10_000n;
  const calls: BatchCall[] = [];
  // once, for good: UniPad's own venue / fee router (the same standing approval ArcVenueTrade gives)
  if (allowance < p.amountIn) calls.push({ to: tin, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }) });
  calls.push(trade(minOut));
  return { calls, out, minOut, quote, me };
}

/** Spend exactly `amountIn` raw units of `quote` on `token` (approval + buy in one prompt where the wallet batches). */
export async function arcVenueBuyExact(p: { token: string; quote: Address; amountIn: bigint; slippageBps?: number }): Promise<{ txHash: Hex; out: bigint }> {
  const plan = await planVenueTrade({ token: p.token, side: "buy", amountIn: p.amountIn, slippageBps: p.slippageBps, quote: p.quote });
  return { txHash: await sendBatch(ARC_MAINNET_CHAIN_ID, plan.me, plan.calls), out: plan.out };
}

/** Sell exactly `amountIn` raw tokens of `token` for its pool's quote (approval + sell in one prompt where it batches). */
export async function arcVenueSellExact(p: { token: string; amountIn: bigint; slippageBps?: number }): Promise<{ txHash: Hex; out: bigint; quote: Address }> {
  const plan = await planVenueTrade({ token: p.token, side: "sell", amountIn: p.amountIn, slippageBps: p.slippageBps });
  return { txHash: await sendBatch(ARC_MAINNET_CHAIN_ID, plan.me, plan.calls), out: plan.out, quote: plan.quote };
}
