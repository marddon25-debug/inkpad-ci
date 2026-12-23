"use client";
// The Arc DEX: quote across every enabled v3 tier in ONE round trip, then swap through
// ArcSwapRouter, which takes the platform fee off the input.
//
// WHY A QUOTER AND NOT slot0: reading the pool's spot price client-side is one cheap call and
// is wrong for anything but a dust trade, because it ignores the ticks the swap crosses. The
// quote here is what the pool will actually pay.
//
// WHY MULTICALL: four tiers would otherwise be four sequential eth_calls on a chain whose
// public RPC rate-limits. Arc has the canonical Multicall3 (verified on chain, 3,808 bytes)
// and wagmi already registers it for 5042, so `multicall` collapses the whole scan into one
// request. Tiers with no pool revert; `allowFailure` is what makes that a normal answer
// rather than a thrown error.
import { multicall, readContract, simulateContract, writeContract, waitForTransactionReceipt, getTransactionCount, getBytecode, getAccount } from "wagmi/actions";
import { erc20Abi, getAddress, parseEventLogs, zeroAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain, requireChain, quoterFor, swapRouterFor, cappedSwapRouterFor, feeTiersFor, v3DexLabel, SWAP_FEE_BPS, MAX_IMPACT_BPS } from "@/lib/chains";
import { arcSwapRouterAbi } from "@/lib/generated/arcSwapRouter.abi";
import { cappedSwapRouterAbi } from "@/lib/generated/cappedSwapRouter.abi";
import { assertWriteReceipt, positiveUint256, walletWriteGuard } from "@/lib/client/walletWriteGuard";
import { isRevert } from "@/lib/client/rpcErrors";
import { settledAllowance } from "@/lib/client/settledAllowance";
export { isRevert };

const Q96 = 1n << 96n;

/** QuoterV2. Declared `view` so it can be batched: it never writes, and every call we make
 *  is an eth_call. Uniswap ships it non-payable because it reverts internally to unwind. */
const quoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "view",
    inputs: [
      {
        type: "tuple",
        name: "params",
        components: [
          { type: "address", name: "tokenIn" },
          { type: "address", name: "tokenOut" },
          { type: "uint256", name: "amountIn" },
          { type: "uint24", name: "fee" },
          { type: "uint160", name: "sqrtPriceLimitX96" },
        ],
      },
    ],
    outputs: [
      { type: "uint256", name: "amountOut" },
      { type: "uint160", name: "sqrtPriceX96After" },
      { type: "uint32", name: "initializedTicksCrossed" },
      { type: "uint256", name: "gasEstimate" },
    ],
  },
] as const;

/** The minimum a swap UI needs to price and label a token. Decimals are carried, never
 *  assumed: Arc's own base asset is 6, and defaulting to 18 misprices every field. */
export type SwapToken = {
  address: Address;
  symbol: string;
  decimals: number;
  /** A creator-uploaded base64 raster, straight from the launch feed. Carried on the token
   *  rather than looked up later: the picker has it and the panels need it, and dropping it
   *  at selection is why a launch with a real image still showed a generated glyph. */
  logo?: string;
};

/** The output token's transfer tax at this moment, in bps, or 0 when it has none.
 *  QuoterV2 prices the POOL swap and knows nothing about a fee-on-transfer token, so a floor
 *  derived from its number alone is unreachable by exactly the tax and EVERY swap reverts.
 *  Measured on Arc: the quoter said 687,476e18, the chain paid 653,102e18 - 5.0% short, which
 *  is the token's tax to the basis point. */
const currentTaxAbi = [{ type: "function", name: "currentTaxBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] }] as const;

async function outputTaxBps(chainId: number, token: Address): Promise<bigint> {
  try {
    const bps = await readContract(wagmiConfig, {
      chainId, address: token,
      abi: currentTaxAbi,
      functionName: "currentTaxBps",
    });
    return BigInt(bps as number);
  } catch (e) {
    // A REVERT means the token has no such getter: an ordinary ERC-20, which charges nothing
    // on transfer. A TRANSPORT failure means we do not know - and "we do not know" must not
    // become 0, because a taxed token quoted as untaxed gets a floor the router can never
    // meet, and the swap then reverts Slippage every time with nothing on screen to say why.
    if (isRevert(e)) return 0n;
    throw new SwapUnavailable("Could not read this token's transfer tax from the network. Nothing was sent; try again in a moment.");
  }
}

export type SwapQuote = {
  /** Binds the reviewed quote to its input; never reuse it after a form/network change. */
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  quotedAt: number;
  /** The tier that pays best, of those that have a pool at all. */
  poolFee: number;
  /** What actually LANDS in the wallet: the pool's output less the token's transfer tax.
   *  This is the number to show and the number to derive a floor from. */
  amountOut: bigint;
  /** The pool's own output, before the token's tax. Kept so the fee can be shown. */
  poolOut: bigint;
  /** The output token's transfer tax at quote time, in bps. */
  taxBps: bigint;
  /** Taken off the input by ArcSwapRouter, in the input token. */
  platformFee: bigint;
  /** The router's fee in bps, READ FROM CHAIN (`feeBps()`) for the router this quote is for
   *  (SWAP_FEE_BPS only when the read failed). executeSwap refuses a router whose fee differs. */
  feeBps?: number;
  /** What actually reaches the pool. */
  swapIn: bigint;
  /** Every tier we found a price on, best first - shown so the choice is visible, not magic. */
  tried: { poolFee: number; amountOut: bigint }[];
  /** The winning pool's PRE-TRADE price, tokenOut raw units per tokenIn raw unit, X96.
   *  Null where no capped router is deployed to read it from. */
  spotX96: bigint | null;
  /** True price impact in bps, computed EXACTLY as CappedSwapRouter computes it on chain:
   *  what `swapIn` should have returned at the pre-trade price, against what actually lands.
   *
   *  This replaced a number that was not price impact at all - the old page compared the best
   *  tier's output against another TIER's output, which is a cross-tier spread and is null
   *  whenever a pair trades on only one tier (the common case). A trade can move a pool 40%
   *  and that spread still reads 0.
   *
   *  Null when it cannot be computed, never 0 - an unknown impact must not render as a safe
   *  one. The platform fee is excluded (charging our own fee against the impact budget would
   *  quietly shrink a 5% cap to 4.5%); the output token's transfer tax IS included, because
   *  the trader felt it. Both choices match the contract. */
  impactBps: number | null;
};

export class SwapUnavailable extends Error {}
export const MAX_SWAP_QUOTE_AGE_MS = 120_000;

/** ArcSwapRouter / CappedSwapRouter `MAX_FEE_BPS`: no router of ours can charge more than 1%. */
export const ROUTER_MAX_FEE_BPS = 100;
const routerFeeCache = new Map<string, { at: number; bps: number }>();

/** THE ROUTER'S FEE, read from chain: `feeBps()` on the router a swap would use (capped or not),
 *  cached 60 s. Today's routers fix it at 50 bps; a router with an owner-settable fee is shown at
 *  whatever it charges now. Falls back to SWAP_FEE_BPS only when the read fails (executeSwap then
 *  re-reads it before signing and refuses a mismatch). A value above the 1% cap is refused. */
export async function routerFeeBps(chainKey: string, capped = false): Promise<number> {
  const cfg = requireChain(chainKey);
  const router = capped ? cappedSwapRouterFor(cfg) : swapRouterFor(cfg);
  if (!router) return SWAP_FEE_BPS;
  const key = `${cfg.chainId}:${router.toLowerCase()}`;
  const hit = routerFeeCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.bps;
  let bps: number;
  try {
    bps = Number(await readContract(wagmiConfig, { chainId: cfg.chainId, address: getAddress(router), abi: arcSwapRouterAbi, functionName: "feeBps" }));
  } catch {
    return SWAP_FEE_BPS;
  }
  if (!Number.isInteger(bps) || bps < 0 || bps > ROUTER_MAX_FEE_BPS) {
    throw new SwapUnavailable("The swap router reports a fee above its 1% cap. Nothing was sent.");
  }
  routerFeeCache.set(key, { at: Date.now(), bps });
  return bps;
}

/** Walk a viem error chain for a decoded custom revert by name, returning its args.
 *  viem nests the decoded error several causes deep and the depth differs between a failed
 *  simulation and a failed write, so this looks rather than assuming a shape. */
function findRevert(e: unknown, name: string): readonly unknown[] | null {
  for (let cur: any = e, i = 0; cur && i < 8; cur = cur.cause, i++) {
    if (cur?.data?.errorName === name) return (cur.data.args ?? []) as readonly unknown[];
    if (cur?.errorName === name) return (cur.args ?? []) as readonly unknown[];
  }
  return null;
}

/** Turn a wallet/RPC failure into something a person can act on.
 *
 *  viem reports anything thrown during a write as "The contract function 'swap' reverted",
 *  which is FLATLY WRONG for a node-level rejection: nothing reached the contract. A user who
 *  reads that goes looking for a bug in the swap, when the fix is in their wallet. These are
 *  the node errors that actually occur on Arc, named. */
export function explainWriteError(e: unknown, chainKey?: string): string {
  const cfg = chainKey ? getChain(chainKey) : null;
  const onArc = !cfg || cfg.key === "arc-mainnet";
  // ImpactTooHigh(impactBps, maxBps) carries the numbers, so say them. viem can only decode
  // this because the generated ABI keeps its `error` entries WITH their inputs - an ABI
  // trimmed to functions turns every custom revert into an unreadable 4-byte selector.
  const named = findRevert(e, "ImpactTooHigh");
  if (named) {
    const [got, max] = named as [bigint, bigint];
    return `Too big for this pool right now: it would move the price ${(Number(got) / 100).toFixed(2)}%, and the cap is ${Number(max) / 100}%. Nothing was sent. Use the suggested maximum, or turn the cap off if you accept the impact.`;
  }
  const raw = `${(e as any)?.shortMessage ?? ""} ${(e as any)?.details ?? ""} ${(e as any)?.message ?? ""}`.toLowerCase();
  if (raw.includes("replacement transaction underpriced")) {
    // Deliberately NOT "you have a pending transaction". Measured on Arc: one RPC provider
    // (dRPC free tier) ACCEPTS eth_sendRawTransaction, returns a hash, never broadcasts, and
    // then reports phantom pending nonces forever - while two other endpoints showed the
    // same wallet completely clean and nothing ever mined. Raising gas cannot fix that; a
    // 12x bid was also swallowed. The transaction never leaves the wallet's own RPC, so the
    // fix is the RPC URL, not the gas and not a cancel. `checkWalletRpc` below confirms which
    // of the two it is before anyone is sent to the wrong place.
    return "The wallet RPC rejected the replacement fee. Check the transaction's status and any pending transactions before retrying; this error alone cannot establish whether an earlier transaction was broadcast.";
  }
  if (raw.includes("nonce too low") || raw.includes("already known")) {
    return "Your wallet's nonce is out of step with the network. Clear the activity/nonce data for this account in your wallet, then retry.";
  }
  if (raw.includes("transaction underpriced") || raw.includes("fee cap") || raw.includes("max fee per gas")) {
    return `The gas price your wallet offered is below what ${cfg?.label ?? "the network"} is accepting right now. Raise the gas setting, or wait for the base fee to fall, and retry.`;
  }
  if (raw.includes("insufficient funds") || raw.includes("outoffunds")) { // (the second is how Ink's nodes say it)
    // Arc is the one chain where the gas coin is the trading asset; everywhere else the two
    // are different coins and the user needs to know which one ran out.
    return onArc
      ? "Not enough USDC to cover the trade plus gas. On Arc, USDC is the gas token."
      : `Not enough ${cfg!.nativeSymbol} on ${cfg!.label} for this and the network fee. Top up ${cfg!.nativeSymbol} and retry.`;
  }
  if (raw.includes("user rejected") || raw.includes("user denied") || (e as any)?.code === 4001) {
    return "Cancelled in your wallet.";
  }
  // A genuine contract revert - let the real reason through.
  return (e as any)?.shortMessage || (e as any)?.message || "Swap failed.";
}

/** Does this chain have a Multicall3 registered with wagmi?
 *
 *  All four served chains do (3,808 bytes at the canonical address on Arc, Robinhood, BNB
 *  Chain and Monad, measured 2026-09-21; see lib/wagmi.ts). This stays a question rather than
 *  an assumption because viem's `multicall` THROWS on a chain whose config does not declare
 *  one, and a bridge-only chain may not.
 */
function hasMulticall(chainId: number): boolean {
  const c = wagmiConfig.chains.find((x) => x.id === chainId);
  return !!(c as { contracts?: { multicall3?: { address?: string } } } | undefined)?.contracts?.multicall3?.address;
}

/** allowFailure-style batch read that works with or without Multicall3.
 *
 *  One request where the chain has Multicall3; N parallel requests where it does not. Same
 *  shape either way, so callers never branch. Slower without it - that is the cost of the
 *  chain not having the contract, not a reason to leave the chain unsupported. */
type BatchResult = { status: "success" | "failure"; result?: unknown; /** the node did not answer */ transport?: boolean };
async function batchRead(chainId: number, contracts: readonly unknown[]): Promise<BatchResult[]> {
  if (hasMulticall(chainId)) {
    // Inside one aggregate3 a failed entry is a REVERT - the node answered. A node that does
    // not answer fails the whole call, which throws to the caller.
    return (await multicall(wagmiConfig, { chainId, allowFailure: true, contracts: contracts as never })) as never;
  }
  const settled = await Promise.allSettled(
    contracts.map((c) => readContract(wagmiConfig, { chainId, ...(c as object) } as never)),
  );
  // Without Multicall3 each entry is its own request, so a timeout or a 429 on one of them
  // must stay distinguishable from a revert: the first means "unknown", the second "no pool".
  return settled.map((r) =>
    r.status === "fulfilled"
      ? { status: "success" as const, result: r.value }
      : { status: "failure" as const, transport: !isRevert(r.reason) },
  );
}

/** Quote `amountIn` of `tokenIn` into `tokenOut` across all enabled tiers, in one request. */
export async function quoteSwap(
  chainKey: string,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  opts: { capped?: boolean } = {},
): Promise<SwapQuote> {
  const cfg = requireChain(chainKey);
  const quotedAt = Date.now();
  tokenIn = getAddress(tokenIn);
  tokenOut = getAddress(tokenOut);
  const quoter = quoterFor(cfg);
  if (!quoter) throw new SwapUnavailable(`No quoter is configured on ${cfg.label}.`);
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) throw new SwapUnavailable("Pick two different tokens.");
  positiveUint256(amountIn, "Swap input");

  // The router skims the fee BEFORE swapping, so the pool prices `swapIn`, not `amountIn`.
  // Quoting the gross amount would overstate the output by the fee on every single quote.
  const feeBps = await routerFeeBps(chainKey, opts.capped === true);
  const platformFee = (amountIn * BigInt(feeBps)) / 10000n;
  const swapIn = amountIn - platformFee;
  if (swapIn <= 0n) throw new SwapUnavailable("Amount is too small to cover the swap fee.");

  // The spot reads ride along in the SAME request as the tier quotes rather than following
  // them. They are needed for every tier (the winner is not known until the quotes land) and
  // Multicall3 batches them for free; a second round trip would double the latency of every
  // keystroke on a chain whose public RPC rate-limits.
  const capped = cappedSwapRouterFor(cfg);
  const tiers = feeTiersFor(cfg);
  const quoteCalls = tiers.map((fee) => ({
    address: quoter as Address,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle" as const,
    args: [{ tokenIn, tokenOut, amountIn: swapIn, fee, sqrtPriceLimitX96: 0n }],
  }));
  const spotCalls = capped
    ? tiers.map((fee) => ({
        address: capped as Address,
        abi: cappedSwapRouterAbi,
        functionName: "spotPrice" as const,
        args: [tokenIn, tokenOut, fee] as const,
      }))
    : [];
  // The output token's transfer tax rides in the same request too (it used to be a second round trip after the
  // quotes, adding a whole RPC hop to every keystroke).
  const taxCall = { address: tokenOut, abi: currentTaxAbi, functionName: "currentTaxBps" as const };
  const all = await batchRead(cfg.chainId, [...quoteCalls, ...spotCalls, taxCall]);
  const results = all.slice(0, quoteCalls.length);
  const spots = all.slice(quoteCalls.length, quoteCalls.length + spotCalls.length);
  const taxRes = all[all.length - 1];

  const tried: { poolFee: number; amountOut: bigint }[] = [];
  results.forEach((r, i) => {
    // A tier with no pool reverts. That is the normal shape of "this pair only trades at 0.3%",
    // not an error to surface - so it is dropped, and only an EMPTY list is a failure.
    if (r.status !== "success") return;
    const out = (r.result as readonly bigint[])[0];
    if (out > 0n) tried.push({ poolFee: tiers[i], amountOut: out });
  });
  tried.sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
  if (tried.length === 0) {
    if (results.some((r) => r.transport)) {
      throw new SwapUnavailable(`${cfg.label}'s RPC did not answer every price check, so this pair could not be priced. Try again in a moment.`);
    }
    throw new SwapUnavailable(`No ${v3DexLabel(cfg)} pool with liquidity for this pair on ${cfg.label}.`);
  }

  // Tax applies to every tier equally, so it does not change WHICH pool wins - only what the
  // trader receives, which is what the floor must be built from.
  // A revert means no such getter (an ordinary ERC-20, untaxed); a transport failure must not become 0 (see outputTaxBps).
  const taxBps = taxRes.status === "success" ? BigInt(taxRes.result as number) : taxRes.transport ? await outputTaxBps(cfg.chainId, tokenOut) : 0n;
  const poolOut = tried[0].amountOut;
  const net = taxBps > 0n ? (poolOut * (10000n - taxBps)) / 10000n : poolOut;

  const winner = tiers.indexOf(tried[0].poolFee);
  const spotRes = winner >= 0 ? spots[winner] : undefined;
  const spotX96 =
    spotRes && spotRes.status === "success" ? ((spotRes.result as readonly unknown[])[0] as bigint) : null;

  return {
    chainId: cfg.chainId, tokenIn, tokenOut, amountIn, quotedAt,
    poolFee: tried[0].poolFee,
    amountOut: net,
    poolOut,
    taxBps,
    platformFee,
    feeBps,
    swapIn,
    tried,
    spotX96,
    impactBps: impactBpsOf(swapIn, net, spotX96),
  };
}

/** Price impact in bps, byte-for-byte the contract's own arithmetic.
 *
 *  CappedSwapRouter:
 *      ideal     = mulDiv(swapIn, priceX96, Q96)
 *      impactBps = ideal <= amountOut ? 0 : ((ideal - amountOut) * 10000) / ideal
 *
 *  Reimplemented rather than read back from the chain so the UI can show the number BEFORE a
 *  trade is attempted. It has to agree with the contract to the bp or the page promises a
 *  fill the router then refuses, so `swap-impact.test.mjs` pins it against the Solidity. */
export function impactBpsOf(swapIn: bigint, amountOut: bigint, spotX96: bigint | null): number | null {
  if (spotX96 === null || spotX96 <= 0n || swapIn <= 0n) return null;
  const ideal = (swapIn * spotX96) / Q96;
  if (ideal <= 0n) return null;
  if (ideal <= amountOut) return 0;
  return Number(((ideal - amountOut) * 10000n) / ideal);
}

/** One rung of the depth ladder: a candidate GROSS input and what it would cost to trade. */
export type DepthPoint = { amountIn: bigint; amountOut: bigint; impactBps: number | null; fits: boolean };

/** THE LARGEST TRADE THAT STILL FITS INSIDE THE CAP, RIGHT NOW.
 *
 *  There is no closed form for this. Impact depends on every tick the swap crosses, so the
 *  only honest answer comes from asking the quoter what a given size actually returns. The
 *  contract says as much in its own comment: a front end brackets by simulation.
 *
 *  Two rounds, one multicall each, rather than a serial bisection:
 *    1. a geometric ladder over six decades, which brackets the answer AND doubles as the
 *       depth curve worth showing the user;
 *    2. a linear sweep inside that bracket to sharpen it.
 *  Serial halving would be ~20 sequential eth_calls on a rate-limited public RPC. This is 2
 *  requests, and the ladder is the more useful artifact anyway - the cliff matters more than
 *  the number. A pool can sit at 4.4% and then jump to 20% for twice the size.
 *
 *  Returns maxIn = null when even the smallest rung is refused. That is NOT "no limit"; it is
 *  "this pool is too thin to trade inside the cap at all", and the caller must say so. */
export async function probeDepth(
  chainKey: string,
  p: {
    tokenIn: Address;
    tokenOut: Address;
    poolFee: number;
    decimalsIn: number;
    spotX96: bigint;
    taxBps: bigint;
    capBps?: number;
    /** The router fee the quote was built with (SwapQuote.feeBps); SWAP_FEE_BPS if absent. */
    feeBps?: number;
  },
): Promise<{ curve: DepthPoint[]; maxIn: bigint | null; aboveCeiling: boolean; smallestTested: bigint }> {
  const cfg = getChain(chainKey);
  const quoter = quoterFor(cfg);
  if (!quoter) throw new SwapUnavailable(`No quoter is configured on ${cfg.label}.`);
  const cap = p.capBps ?? MAX_IMPACT_BPS;
  const routerFee = BigInt(p.feeBps ?? SWAP_FEE_BPS);
  const unit = 10n ** BigInt(p.decimalsIn);

  const ask = async (grosses: bigint[]): Promise<DepthPoint[]> => {
    const calls = grosses.map((gross) => {
      const swapIn = gross - (gross * routerFee) / 10000n;
      return {
        address: quoter as Address,
        abi: quoterAbi,
        functionName: "quoteExactInputSingle" as const,
        args: [{ tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: swapIn, fee: p.poolFee, sqrtPriceLimitX96: 0n }],
      };
    });
    const res = await batchRead(cfg.chainId, calls);
    // A rung the node did not answer is UNKNOWN. Folding it into "does not fit" would shrink
    // the reported maximum, or produce an absolute "nothing fits", out of an RPC hiccup.
    if (res.some((r) => r.transport)) {
      throw new SwapUnavailable(`${cfg.label}'s RPC did not answer every size in the depth check, so no reading was taken. Try again.`);
    }
    return res.map((r, i) => {
      const gross = grosses[i];
      const swapIn = gross - (gross * routerFee) / 10000n;
      // A reverting quote means the pool cannot fill that size at all. That is the most
      // emphatic possible "does not fit" - it must never read as an unknown that a caller
      // might round down to zero impact.
      if (r.status !== "success") return { amountIn: gross, amountOut: 0n, impactBps: null, fits: false };
      const raw = (r.result as readonly bigint[])[0];
      const net = p.taxBps > 0n ? (raw * (10000n - p.taxBps)) / 10000n : raw;
      const bps = impactBpsOf(swapIn, net, p.spotX96);
      return { amountIn: gross, amountOut: net, impactBps: bps, fits: bps !== null && bps <= cap };
    });
  };

  // Round 1: half-decade steps from 1e-4 units up to 1e6 units of tokenIn - TEN decades.
  //
  // The floor used to be one whole unit, and that was a bug with teeth: on a thin pool where
  // $1 already blows the cap, every rung failed and the caller reported "no size fits" - an
  // absolute claim. It was false. $0.02 into that same pool measures 2.09% and fills. The
  // search had simply never looked below its own floor and then rendered the gap as a
  // finding. A range that was not tested must not come back as a range that was refused,
  // which is why `smallestTested` is returned and the UI quotes it instead of generalising.
  const ladder: bigint[] = [];
  for (let k = 0; k <= 20; k++) {
    const decade = k - 8; // k=0 -> 1e-4 units, k=20 -> 1e6 units, in half-decade steps
    const pow = Math.floor(decade / 2);
    const half = decade % 2 !== 0;
    const scaled = pow >= 0 ? unit * 10n ** BigInt(pow) : unit / 10n ** BigInt(-pow);
    const v = half ? (scaled * 316n) / 100n : scaled;
    // Sub-unit rungs round to 0 on a low-decimal token; drop them rather than quoting dust.
    if (v > 0n && !ladder.includes(v)) ladder.push(v);
  }
  ladder.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const curve = await ask(ladder);
  const smallestTested = ladder[0];

  const lastFit = curve.reduce((acc, pt, i) => (pt.fits ? i : acc), -1);
  if (lastFit < 0) return { curve, maxIn: null, aboveCeiling: false, smallestTested };
  if (lastFit === curve.length - 1) return { curve, maxIn: curve[lastFit].amountIn, aboveCeiling: true, smallestTested };

  // Round 2: sharpen between the last rung that fit and the first that did not.
  const lo = curve[lastFit].amountIn;
  const hi = curve[lastFit + 1].amountIn;
  const step = (hi - lo) / 13n;
  const fine: bigint[] = [];
  for (let i = 1n; i <= 12n; i++) {
    const v = lo + step * i;
    if (v > lo && v < hi) fine.push(v);
  }
  if (fine.length === 0) return { curve, maxIn: lo, aboveCeiling: false, smallestTested };
  const sharp = await ask(fine);
  const best = sharp.reduce<bigint>((acc, pt) => (pt.fits && pt.amountIn > acc ? pt.amountIn : acc), lo);
  return { curve, maxIn: best, aboveCeiling: false, smallestTested };
}

/** HOW MUCH OF THE BASE ASSET THIS PAIRING ASSET CAN ABSORB INSIDE THE 5% CAP, RIGHT NOW.
 *
 *  The create page shows a snapshot from chains.ts for an instant first paint, then calls
 *  this for the asset actually chosen. Depth is not a property of a token, it is a property
 *  of a pool at a moment, and a number cached in a config file is only ever a hint. Pairing a
 *  launch against a thin asset is a decision worth making against a live reading.
 *
 *  Built out of `quoteSwap` + `probeDepth` rather than new arithmetic, so it inherits the
 *  tier selection, the transfer-tax netting and the impact formula that are already pinned to
 *  the contract by swap-impact.test.mjs.
 *
 *  Returns null when it could not be measured. NOT zero - see probeDepth. */
export async function measureQuoteCapacity(
  chainKey: string,
  baseToken: Address,
  quoteToken: Address,
  baseDecimals: number,
  quoteDecimals?: number,
  /** The impact ceiling to measure to, in bps. Default: the router's 5% cap. The create page
   *  also asks for 200 (the ± 2% depth it labels Deep / Medium / Thin). */
  capBps?: number,
): Promise<{
  maxIn: bigint | null;
  poolFee: number;
  smallestTested: bigint;
  /** Depth measured BUYING the pairing asset. */
  buyIn: bigint | null;
  /** Depth measured SELLING it back, valued in the base. */
  sellBack: bigint | null;
  /** True when one direction is materially thinner than the other. */
  oneSided: boolean;
} | null> {
  if (baseToken.toLowerCase() === quoteToken.toLowerCase()) return null;
  const probe = 10n ** BigInt(baseDecimals);
  const q = await quoteSwap(chainKey, baseToken, quoteToken, probe).catch(() => null);
  if (!q || q.spotX96 === null) return null;

  // BOTH DIRECTIONS, and the answer is the WORSE one.
  //
  // Measuring only the buy side is how a one-sided pool passes for a deep one. Arc's bridged
  // USDC measured $1,645,996 buying and $2.88 selling, because its pool held 2.91 native USDC
  // against 42,454,660 bridged - a million dollars in and nothing out. A creator choosing a
  // pairing asset is choosing the door their holders leave through, so the exit is the number
  // that matters, and it is routinely the smaller one: OPENAI takes $90 in and gives $6 back.
  const buy = await probeDepth(chainKey, {
    tokenIn: baseToken, tokenOut: quoteToken, poolFee: q.poolFee,
    decimalsIn: baseDecimals, spotX96: q.spotX96, taxBps: q.taxBps, capBps,
  }).catch(() => null);
  if (!buy) return null;

  const qDec = quoteDecimals ?? baseDecimals;
  const rev = await quoteSwap(chainKey, quoteToken, baseToken, 10n ** BigInt(qDec)).catch(() => null);
  let sellBack: bigint | null = null;
  if (rev && rev.spotX96 !== null) {
    const sell = await probeDepth(chainKey, {
      tokenIn: quoteToken, tokenOut: baseToken, poolFee: rev.poolFee,
      decimalsIn: qDec, spotX96: rev.spotX96, taxBps: rev.taxBps, capBps,
    }).catch(() => null);
    // Reported in BASE units so the two numbers are comparable: the largest sale that fits,
    // valued at what it actually returns.
    if (sell?.maxIn) {
      const priced = await quoteSwap(chainKey, quoteToken, baseToken, sell.maxIn).catch(() => null);
      sellBack = priced ? priced.amountOut : null;
    } else if (sell) {
      sellBack = 0n;
    }
  }

  // An UNMEASURED exit is not a healthy one, but it is also not a proven trap, so it does not
  // silently become the answer - maxIn falls back to the buy side and `oneSided` stays false
  // only because we have nothing to assert. The UI says which it is.
  const maxIn =
    sellBack === null ? buy.maxIn : buy.maxIn === null ? sellBack : buy.maxIn < sellBack ? buy.maxIn : sellBack;
  const oneSided =
    sellBack !== null && buy.maxIn !== null && buy.maxIn > 0n && sellBack * 3n < buy.maxIn;

  return { maxIn, poolFee: q.poolFee, smallestTested: buy.smallestTested, buyIn: buy.maxIn, sellBack, oneSided };
}

/** minOut from a quote and a tolerance. Never returns 0: the router refuses a zero floor, and
 *  it is right to - a zero floor is "fill me at any price", which is how the Arc canary lost
 *  86% of its principal to a sandwich. */
export function floorFrom(amountOut: bigint, slippageBps: number): bigint {
  positiveUint256(amountOut, "Quoted output");
  if (!Number.isFinite(slippageBps)) throw new SwapUnavailable("Choose a finite slippage tolerance.");
  const bps = BigInt(Math.max(1, Math.min(5000, Math.round(slippageBps))));
  const floor = (amountOut * (10000n - bps)) / 10000n;
  return floor > 0n ? floor : 1n;
}

export async function executeSwap(
  chainKey: string,
  p: {
    tokenIn: Address;
    tokenOut: Address;
    poolFee: number;
    amountIn: bigint;
    minAmountOut: bigint;
    owner: Address;
    quote: SwapQuote;
    deadlineSeconds?: number;
    /** Route through CappedSwapRouter, which REVERTS above MAX_IMPACT_BPS instead of filling.
     *  Opt-in and never inferred: on a fresh single-sided launch pool the opening buy moves
     *  the price far more than 5%, so defaulting this on would refuse most first trades and
     *  read as a broken swap rather than as a policy. */
    capped?: boolean;
  },
): Promise<{ hash: `0x${string}`; amountOut: bigint }> {
  const cfg = requireChain(chainKey);
  // Callers retain these objects while approvals are pending. Preserve the reviewed
  // values so a subsequent form edit cannot change the transaction being prepared.
  p = { ...p, quote: { ...p.quote } };
  p.tokenIn = getAddress(p.tokenIn);
  p.tokenOut = getAddress(p.tokenOut);
  p.owner = getAddress(p.owner);
  if ([p.tokenIn, p.tokenOut, p.owner].includes(zeroAddress)) throw new SwapUnavailable("Swap addresses must be nonzero.");
  if (p.tokenIn === p.tokenOut) throw new SwapUnavailable("Pick two different tokens.");
  positiveUint256(p.amountIn, "Swap input");
  if (p.minAmountOut <= 0n) throw new SwapUnavailable("A zero minimum is not slippage protection.");
  positiveUint256(p.minAmountOut, "Minimum output");
  if (!Number.isInteger(p.poolFee) || !feeTiersFor(cfg).includes(p.poolFee)) throw new SwapUnavailable("This pool fee is not enabled on the selected network.");
  const lifetime = p.deadlineSeconds ?? 600;
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 1200) throw new SwapUnavailable("Swap deadline must be between 1 and 1200 seconds.");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + lifetime);
  const assertQuote = () => {
    const q = p.quote;
    if (q.chainId !== cfg.chainId || q.tokenIn?.toLowerCase() !== p.tokenIn.toLowerCase() || q.tokenOut?.toLowerCase() !== p.tokenOut.toLowerCase() || q.amountIn !== p.amountIn || q.poolFee !== p.poolFee) {
      throw new SwapUnavailable("The quote belongs to a different network, token pair or amount. Refresh the quote.");
    }
    positiveUint256(q.amountOut, "Quoted output");
    if (p.minAmountOut > q.amountOut) throw new SwapUnavailable("Minimum output exceeds the reviewed quote. Refresh the quote.");
    if (!Number.isSafeInteger(q.quotedAt) || q.quotedAt > Date.now() || Date.now() - q.quotedAt > MAX_SWAP_QUOTE_AGE_MS || BigInt(Math.floor(Date.now() / 1000)) >= deadline) {
      throw new SwapUnavailable("This quote has expired. Refresh it before signing the swap.");
    }
  };
  assertQuote();
  // Fail loudly rather than quietly downgrading. Falling back to the uncapped router when the
  // caller asked for the capped one would drop the only protection they requested, and the
  // trade would succeed - so they would never find out.
  const router = p.capped ? cappedSwapRouterFor(cfg) : swapRouterFor(cfg);
  if (!router) {
    throw new SwapUnavailable(
      p.capped
        ? `The impact-capped router is not deployed on ${cfg.label}.`
        : `The swap router is not deployed on ${cfg.label}.`,
    );
  }
  const routerAddress = getAddress(router);
  if (routerAddress === zeroAddress) throw new SwapUnavailable("The swap router is not deployed on this network.");
  const chainId = cfg.chainId;
  const guard = walletWriteGuard(chainId, p.owner);
  await guard.assert();
  // A configured address alone is not a usable route. Verify deployed code and the
  // immutable factory/fee before granting it any new allowance.
  const [codes, factory, fee, cap] = await Promise.all([
    Promise.all([routerAddress, p.tokenIn, p.tokenOut].map(address => getBytecode(wagmiConfig, { chainId, address }))),
    readContract(wagmiConfig, { chainId, address: routerAddress, abi: arcSwapRouterAbi, functionName: "factory" }),
    readContract(wagmiConfig, { chainId, address: routerAddress, abi: arcSwapRouterAbi, functionName: "feeBps" }),
    p.capped ? readContract(wagmiConfig, { chainId, address: routerAddress, abi: cappedSwapRouterAbi, functionName: "MAX_IMPACT_BPS" }) : Promise.resolve(BigInt(MAX_IMPACT_BPS)),
  ]);
  // The fee is the router's own (owner-settable on a newer router), so it is checked against
  // the fee the trader REVIEWED in the quote, and against the 1% cap - never a constant.
  const reviewedFee = p.quote.feeBps ?? SWAP_FEE_BPS;
  if (codes.some(code => !code || code === "0x") || factory.toLowerCase() !== cfg.contracts.factory.toLowerCase() || Number(fee) > ROUTER_MAX_FEE_BPS || Number(cap) !== MAX_IMPACT_BPS) {
    throw new SwapUnavailable("The deployed swap route does not match this network's factory, fee or impact policy.");
  }
  if (Number(fee) !== reviewedFee) {
    routerFeeCache.delete(`${chainId}:${routerAddress.toLowerCase()}`); // the next quote re-reads it
    throw new SwapUnavailable("The router's fee changed since this quote. Refresh the quote.");
  }
  const readAllowance = () => readContract(wagmiConfig, {
    chainId, address: p.tokenIn, abi: erc20Abi, functionName: "allowance", args: [p.owner, routerAddress],
  });
  const allowance = await readAllowance();
  if (allowance < p.amountIn) {
    // Reset a nonzero insufficient approval first for tokens that require zeroing.
    for (const amount of allowance > 0n ? [0n, p.amountIn] : [p.amountIn]) {
      assertQuote();
      const approval = { ...guard.binding, address: p.tokenIn, abi: erc20Abi, functionName: "approve" as const, args: [routerAddress, amount] as const };
      const { result } = await simulateContract(wagmiConfig, approval);
      if (result !== true) throw new SwapUnavailable("The input token did not accept the approval simulation.");
      const h = await guard.run(bound => { assertQuote(); return writeContract(wagmiConfig, { ...approval, ...bound }); });
      const receipt = await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId });
      assertWriteReceipt(receipt, h, p.owner, p.tokenIn);
      if (await settledAllowance(readAllowance, amount) !== amount) throw new SwapUnavailable("The token's allowance does not match the confirmed approval. Check the approval before retrying.");
    }
  }
  // Simulated first so a revert surfaces as a message instead of a failed transaction the
  // user paid for. The return value is the router's own MEASURED output (it reads the
  // recipient's balance delta), so it is correct for tokens that tax their transfers.
  assertQuote();
  await guard.assert();
  const swap = {
    ...guard.binding, address: routerAddress,
    abi: p.capped ? cappedSwapRouterAbi : arcSwapRouterAbi, functionName: "swap",
    args: [p.tokenIn, p.tokenOut, p.poolFee, p.amountIn, p.minAmountOut, p.owner, deadline],
  } as const;
  const { result } = await simulateContract(wagmiConfig, swap);
  const simulatedOut = Array.isArray(result) ? result[0] : result;
  if (typeof simulatedOut !== "bigint" || simulatedOut < p.minAmountOut) throw new SwapUnavailable("The simulation did not satisfy the reviewed minimum output.");
  const hash = await guard.run(bound => { assertQuote(); return writeContract(wagmiConfig, { ...swap, ...bound }); });
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
  assertWriteReceipt(receipt, hash, p.owner, routerAddress);
  const events = parseEventLogs({ abi: swap.abi, eventName: "Swapped", logs: receipt.logs, strict: true })
    .filter(event => event.address.toLowerCase() === routerAddress.toLowerCase());
  const settled = events[0]?.args;
  if (events.length !== 1 || !settled || settled.user.toLowerCase() !== p.owner.toLowerCase() || settled.tokenIn.toLowerCase() !== p.tokenIn.toLowerCase() || settled.tokenOut.toLowerCase() !== p.tokenOut.toLowerCase() || settled.amountIn !== p.amountIn || settled.poolFee !== p.poolFee || settled.amountOut < p.minAmountOut) {
    throw new SwapUnavailable(`Transaction ${hash} confirmed, but its swap event could not be verified. Check the receipt before retrying.`);
  }
  return { hash, amountOut: settled.amountOut };
}


/** Does the CHAIN agree with the wallet that something is pending?
 *
 *  A wallet RPC that silently drops transactions reports phantom pending nonces, and the
 *  advice for that ("switch your RPC") is the opposite of the advice for a genuinely stuck
 *  transaction ("speed it up"). Sending someone down the wrong one wastes their afternoon -
 *  so ask a node the app trusts rather than the one that just failed.
 */
export async function pendingOnChain(chainKey: string, owner: Address): Promise<{ stuck: number } | null> {
  try {
    const cfg = getChain(chainKey);
    const [latest, pending] = await Promise.all([
      getTransactionCount(wagmiConfig, { address: owner, blockTag: "latest", chainId: cfg.chainId }),
      getTransactionCount(wagmiConfig, { address: owner, blockTag: "pending", chainId: cfg.chainId }),
    ]);
    return { stuck: Math.max(0, pending - latest) };
  } catch {
    return null;
  }
}


/** Ask the wallet to (re-)register Arc with an RPC that actually broadcasts.
 *
 *  A dapp cannot read or edit a wallet's saved RPC URL - but `wallet_addEthereumChain` is the
 *  one call that reaches those settings. MetaMask treats it as "add this endpoint to chain
 *  5042", and the user approves it in their own UI. That is the only way to repair a wallet
 *  pointed at an endpoint that accepts `eth_sendRawTransaction`, returns a hash, and never
 *  broadcasts - which is what dRPC's free Arc tier does, and no amount of gas or retrying
 *  fixes it because the transaction never leaves that node.
 *
 *  Returns true when the wallet accepted. Throws nothing the caller must handle: a decline is
 *  a choice, reported as false.
 */
export async function repairArcRpc(chainKey: string): Promise<boolean> {
  // ARC ONLY, and it must stay that way. This hands the wallet a specific hardcoded endpoint
  // because ONE measured provider on ONE chain accepts transactions and silently drops them.
  // Firing it on another chain would rewrite a user's working RPC to an Arc URL that cannot
  // serve it - a worse fault than the one being repaired.
  if (chainKey !== "arc-mainnet") return false;
  const cfg = requireChain(chainKey);
  const selected = getAccount(wagmiConfig);
  if (!selected.address || !selected.connector || selected.connector.id === "mock") return false;
  const hex = `0x${cfg.chainId.toString(16)}`;
  try {
    const eth = await selected.connector.getProvider({ chainId: cfg.chainId }) as { request?: (args: { method: string; params: unknown[] }) => Promise<unknown> };
    const current = getAccount(wagmiConfig);
    if (!eth?.request || current.address !== selected.address || current.connector?.uid !== selected.connector.uid) return false;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: hex,
        chainName: cfg.label,
        nativeCurrency: { name: cfg.nativeSymbol, symbol: cfg.nativeSymbol, decimals: 18 },
        // The endpoint measured to actually broadcast. Deliberately NOT the app's read proxy
        // and NOT whatever the wallet already has.
        rpcUrls: [ARC_SEND_RPC],
        ...(cfg.explorer ? { blockExplorerUrls: [cfg.explorer] } : {}),
      }],
    });
    return true;
  } catch {
    return false;
  }
}

/** The Arc endpoint verified to accept AND broadcast transactions. Measured 2026-09-16:
 *  dRPC's free tier returns a hash and drops the transaction, then reports phantom pending
 *  nonces forever; this one and rpc.arc-scan.org both behave. */
export const ARC_SEND_RPC = "https://rpc.mainnet.arc.io";
