// 200-wallet bundle buys on the EVM pads: the chain-reading, signing half of
// lib/bundle/evmCapacity.ts (which holds the measured capacity and the exact curve quotes).
//
// Every follow-up chunk is RE-QUOTED from live state right before it is signed (getLaunch +
// curveOf + the stepped launch tax for a curve; the chain's quoter for a V3LP pool), carries a
// per-wallet floor (withSlippage), is simulated first (eth_call: a chunk the chain would refuse -
// "maxbuy-tx", a graduated curve, an expired deadline - is never signed), and is signed with a gas
// limit sized from the measured per-leg gas. Each wallet's received amount is read back.
import { getAddress, toFunctionSelector, type Address } from "viem";
import { getBlock, getBytecode, getPublicClient, readContract, simulateContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain, type LaunchpadChain } from "@/lib/chains";
// The app's 0.3% swap fee, passed as the bundler's `feeBps` on every chunk (on top of the legs).
import { APP_SWAP_FEE_BPS } from "@/lib/appFee";
// The LIVE rate (owner's APP_FEE_BPS via /api/fee-model?app=1), awaited before a chunk is priced.
import { loadAppFeeBps } from "@/lib/client/appFeeLive";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { launchBundlerAbi } from "@/lib/generated/launchBundler.abi";
import { bundleFeeBpsFor, curveFeeBps } from "@/lib/client/padFee";
import { bundleChunkMinClient, padSupportsAtomicBundle, requireAccount } from "@/lib/client/exec";
import { needsBigBlocks, readUsingBigBlocks, type JsonRpcRequester } from "@/lib/client/bigBlocks";
import {
  bundleGas, chunkQuoteProblem, chunkValue, effectiveTaxBps, evmBundleCapacity, gasLimitFor, quoteCurveChunk, txGasCeiling,
  type EvmBundleCapacity, type EvmBundleKind, type EvmCurveState,
} from "@/lib/bundle/evmCapacity";
import { withSlippage, type ChunkProgress, type ChunkResult, type ChunkStatus } from "@/lib/bundle/plan";
import { isV4VenueChain, quoteVenueLegs } from "@/lib/client/venueQuote";

const erc20BalanceAbi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }] as const;
const padExtraAbi = [
  { type: "function", name: "tradeFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "curveOf", stateMutability: "view", inputs: [{ name: "t", type: "address" }], outputs: [{ type: "uint256" }, { type: "uint256" }] },
  { type: "function", name: "FEE_TIER", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
] as const;
const tokenExtraAbi = [
  { type: "function", name: "launchTime", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "totalFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;
const routerExtraAbi = [
  { type: "function", name: "platformFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "quoteFor", stateMutability: "view", inputs: [{ name: "t", type: "address" }], outputs: [{ type: "address" }] },
] as const;
const quoterAbi = [{
  type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable",
  inputs: [{ name: "params", type: "tuple", components: [
    { name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" }, { name: "amountIn", type: "uint256" },
    { name: "fee", type: "uint24" }, { name: "sqrtPriceLimitX96", type: "uint160" },
  ] }],
  outputs: [{ name: "amountOut", type: "uint256" }, { name: "sqrtPriceX96After", type: "uint160" }, { name: "initializedTicksCrossed", type: "uint32" }, { name: "gasEstimate", type: "uint256" }],
}] as const;

const sel = (name: string) => {
  const item = (launchBundlerAbi as readonly { type: string; name?: string }[]).find((x) => x.type === "function" && x.name === name);
  return item ? toFunctionSelector(item as never).slice(2).toLowerCase() : null;
};
const MIN_SELECTORS = [sel("bundleBuyCurveMin"), sel("bundleBuyV3LPMin")];
/** ERC-20-base bundlers (Arc: the base is Circle USDC, the gas token, with no deposit()) take the
 *  floored V3LP chunk through `bundleBuyV3LPFrom`, which every Arc bundler since 2026-09-16 has. */
const FROM_SELECTORS = [sel("bundleBuyV3LPFrom")];
const minSupport = new Map<string, boolean>();

/** True when the chain's base is an ERC-20 the bundler PULLS (no wrapped native): Arc. */
export function bundlerPullsBase(cfg: LaunchpadChain): boolean {
  return cfg.baseIsWrappedNative === false;
}

/** The chain's bundler for a 200-wallet bundle, on either path (wrapped native or ERC-20 base), or "". */
export function bundleBundlerFor(cfg: LaunchpadChain): string {
  const b = (cfg.contracts.bundler ?? "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(b) ? b : "";
}

/** Does this chain's bundler carry the floored follow-up entry points (pad v3.1; on an ERC-20-base
 *  chain, bundleBuyV3LPFrom)? Read from its deployed bytecode (the dispatcher keeps every
 *  selector); false on any failure - an unreadable node only costs the larger bundle, never a send
 *  without floors. */
export async function bundlerHasFloors(cfg: LaunchpadChain): Promise<boolean> {
  const b = bundleBundlerFor(cfg);
  const sels = bundlerPullsBase(cfg) ? FROM_SELECTORS : MIN_SELECTORS;
  if (!b || sels.some((s) => !s)) return false;
  const key = `${cfg.chainId}:${b.toLowerCase()}`;
  const hit = minSupport.get(key);
  if (hit !== undefined) return hit;
  try {
    const code = ((await getBytecode(wagmiConfig, { chainId: cfg.chainId, address: getAddress(b) })) ?? "").toLowerCase();
    const ok = sels.every((s) => code.includes(s!));
    minSupport.set(key, ok);
    return ok;
  } catch {
    return false;
  }
}

/** The capacity a bundle on this chain gets, from the deployed contracts and (HyperEVM) the
 *  sender's big-block flag. */
export async function evmCapacityFor(chainKey: string, kind: EvmBundleKind, opts: { postLaunch?: boolean; account?: Address } = {}): Promise<EvmBundleCapacity> {
  const cfg = getChain(chainKey);
  const [atomic, floors] = await Promise.all([
    kind === "curve" && !opts.postLaunch ? padSupportsAtomicBundle(chainKey) : Promise.resolve(false),
    bundlerHasFloors(cfg),
  ]);
  let bigBlocks: boolean | undefined;
  if (needsBigBlocks(cfg.chainId) && opts.account) {
    try {
      const client = getPublicClient(wagmiConfig, { chainId: cfg.chainId });
      bigBlocks = client ? await readUsingBigBlocks(client as unknown as JsonRpcRequester, opts.account) : false;
    } catch {
      bigBlocks = false; // unreadable: plan for the small blocks
    }
  }
  return evmBundleCapacity(cfg.key, kind, { atomic, floors, postLaunch: opts.postLaunch, bigBlocks });
}

/** The live curve of `token` and the tax a bundler leg pays right now. */
export async function readLiveCurve(chainKey: string, token: Address): Promise<{ state: EvmCurveState; tradeFeeBps: number; taxBps: number }> {
  const cfg = getChain(chainKey);
  const pad = getAddress(cfg.contracts.launchpad);
  const [v, curve, fee, launchTime, block] = await Promise.all([
    readContract(wagmiConfig, { chainId: cfg.chainId, address: pad, abi: launchpadAbi, functionName: "getLaunch", args: [token] }) as Promise<any>,
    readContract(wagmiConfig, { chainId: cfg.chainId, address: pad, abi: padExtraAbi, functionName: "curveOf", args: [token] }),
    curveFeeBps(cfg.chainId, pad, token), // pad v3.2: the launch's own rate (lib/client/padFee.ts)
    readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: tokenExtraAbi, functionName: "launchTime" }),
    getBlock(wagmiConfig, { chainId: cfg.chainId }),
  ]);
  const state: EvmCurveState = {
    virtualBase: v.virtualBase, virtualToken: v.virtualToken, realBase: v.realBase, gradTarget: (curve as readonly [bigint, bigint])[1], graduated: v.graduated,
  };
  // Quoted at the LATEST block: the launch tax only decays, so the chunk lands at this rate or a
  // lower one and every wallet receives at least its quote.
  const taxBps = effectiveTaxBps(Number(v.baseTaxBps), Number(v.launchTaxBps), Number(v.launchTaxDuration), Number(launchTime), Number(block.timestamp));
  return { state, tradeFeeBps: Number(fee), taxBps };
}

async function balancesOf(chainId: number, token: Address, who: Address[]): Promise<bigint[]> {
  const out: bigint[] = [];
  for (let i = 0; i < who.length; i += 40) {
    out.push(...(await Promise.all(who.slice(i, i + 40).map((a) =>
      readContract(wagmiConfig, { chainId, address: token, abi: erc20BalanceAbi, functionName: "balanceOf", args: [a] }) as Promise<bigint>))));
  }
  return out;
}

const FRIENDLY: [RegExp, string][] = [
  [/maxbuy-tx/, "The token's max-buy window is open: one transaction may not buy more than the cap, however many wallets it is spread over. Lower this chunk's amounts or wait for the window to end."],
  [/NotCurve|0x0ec9ebc9/i, "The curve graduated before this chunk - the rest would buy on the pool instead. Nothing more was sent."],
  [/Slippage|"min"|slippage/i, "The price moved past your slippage floor before this chunk landed."],
];
function friendly(e: unknown): Error {
  const err = e as { shortMessage?: string; message?: string };
  const m = String(err?.shortMessage ?? err?.message ?? e);
  for (const [re, text] of FRIENDLY) if (re.test(m)) return new Error(text);
  return e instanceof Error ? e : new Error(m);
}

/**
 * The executor `runBundleChunks` calls for a CURVE follow-up: re-quote this chunk on the live
 * curve, floors at `slippageBps` under the quote, simulate, sign bundleBuyCurveMin, read back what
 * every wallet received.
 */
export function curveChunkExec(chainKey: string, token: Address, wallets: Address[], amounts: bigint[], slippageBps: number, onQuoted?: (row: ChunkProgress, quoted: bigint[]) => void) {
  return async (row: ChunkProgress, setStatus: (s: ChunkStatus) => void): Promise<ChunkResult> => {
    const cfg = getChain(chainKey);
    const recips = row.wallets.map((i) => wallets[i]);
    const amts = row.wallets.map((i) => amounts[i]);
    const { state, tradeFeeBps, taxBps } = await readLiveCurve(chainKey, token);
    if (state.graduated) throw new Error("The curve has graduated - a bundle can no longer buy on it.");
    await loadAppFeeBps();
    const bundleFee = await bundleFeeBpsFor(cfg.chainId, getAddress(cfg.contracts.launchpad), APP_SWAP_FEE_BPS);
    const q = quoteCurveChunk(state, amts, tradeFeeBps, taxBps);
    const problem = chunkQuoteProblem(q);
    if (problem) throw new Error(problem);
    onQuoted?.(row, q.legs.map((l) => l.net));
    const mins = q.legs.map((l) => withSlippage(l.net, slippageBps));
    const before = await balancesOf(cfg.chainId, token, recips);
    setStatus("signing");
    try {
      const r = await bundleChunkMinClient(chainKey, "bundleBuyCurveMin", {
        token, recipients: recips, amounts: amts, minTokensOut: mins, feeBps: bundleFee,
        value: chunkValue(amts, bundleFee),
        gas: gasLimitFor(bundleGas(cfg.key).curveChunk, recips.length, txGasCeiling(cfg.key).gas),
        onSent: () => setStatus("confirming"),
      });
      const after = await balancesOf(cfg.chainId, token, recips);
      return { tx: r.txHash, received: after.map((a, i) => a - before[i]) };
    } catch (e) {
      throw friendly(e);
    }
  };
}

/**
 * The executor for a V3LP follow-up (native base): each wallet's floor from the chain's quoter on
 * the CUMULATIVE input (leg i = Q(legs 0..i) - Q(legs 0..i-1), after the router's platform fee),
 * net of the token's live levy rounded against the buyer, then `slippageBps` under that.
 * On an ERC-20-base chain (Arc) the amounts are in the base's own units (6-dp USDC) and the chunk
 * goes through bundleBuyV3LPFrom: this chunk's exact need is approved, then pulled.
 */
export function v3ChunkExec(chainKey: string, token: Address, wallets: Address[], amounts: bigint[], slippageBps: number) {
  return async (row: ChunkProgress, setStatus: (s: ChunkStatus) => void): Promise<ChunkResult> => {
    const cfg = getChain(chainKey);
    const recips = row.wallets.map((i) => wallets[i]);
    const amts = row.wallets.map((i) => amounts[i]);
    if (isV4VenueChain(cfg.chainId)) {
      // a v4 venue (Elysium): no v3 quoter or router fee to read; the legs are quoted by simulation (lib/client/venueQuote.ts)
      await loadAppFeeBps();
      const feeBps = await bundleFeeBpsFor(cfg.chainId, getAddress(cfg.contracts.launchpad), APP_SWAP_FEE_BPS);
      const nets = await quoteVenueLegs(chainKey, token, amts);
      if (nets.some((n) => n <= 0n)) throw new Error("A wallet's amount is too small to buy any tokens at this price.");
      const mins = nets.map((n) => withSlippage(n, slippageBps));
      const before = await balancesOf(cfg.chainId, token, recips);
      setStatus("signing");
      try {
        const r = await bundleChunkMinClient(chainKey, "bundleBuyV3LPMin", {
          token, recipients: recips, amounts: amts, minTokensOut: mins, feeBps,
          value: chunkValue(amts, feeBps),
          gas: BigInt(Math.min(400_000 + 260_000 * recips.length, txGasCeiling(cfg.key).gas)),
          onSent: () => setStatus("confirming"),
        });
        const after = await balancesOf(cfg.chainId, token, recips);
        return { tx: r.txHash, received: after.map((a, i) => a - before[i]) };
      } catch (e) {
        throw friendly(e);
      }
    }
    const quoter = (cfg.contracts.quoter ?? "").trim();
    if (!quoter) throw new Error(`No quoter on ${cfg.label}, so this chunk cannot be given slippage floors - it was not sent.`);
    const router = getAddress(cfg.contracts.router);
    const pad = getAddress(cfg.contracts.launchpad);
    await loadAppFeeBps();
    const [quote, pf, tier, levy] = await Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: router, abi: routerExtraAbi, functionName: "quoteFor", args: [token] }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: router, abi: routerExtraAbi, functionName: "platformFeeBps" }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: pad, abi: padExtraAbi, functionName: "FEE_TIER" }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: tokenExtraAbi, functionName: "totalFeeBps" }),
    ]);
    if ((quote as string).toLowerCase() !== cfg.contracts.weth.toLowerCase()) throw new Error("This token is not paired against the chain's base, so the native bundle cannot buy it.");
    let cum = 0n;
    let prevOut = 0n;
    const nets: bigint[] = [];
    for (const a of amts) {
      cum += a - (a * BigInt(pf as number)) / 10000n;
      const sim = await simulateContract(wagmiConfig, {
        chainId: cfg.chainId, address: getAddress(quoter), abi: quoterAbi, functionName: "quoteExactInputSingle",
        args: [{ tokenIn: getAddress(cfg.contracts.weth), tokenOut: token, amountIn: cum, fee: Number(tier), sqrtPriceLimitX96: 0n }],
      });
      const out = (sim.result as readonly [bigint, bigint, number, bigint])[0];
      const leg = out - prevOut;
      prevOut = out;
      const fee = (leg * BigInt(levy as number) + 9999n) / 10000n; // rounded against the buyer
      nets.push(leg > fee ? leg - fee : 0n);
    }
    if (nets.some((n) => n <= 0n)) throw new Error("A wallet's amount is too small to buy any tokens at this price.");
    const mins = nets.map((n) => withSlippage(n, slippageBps));
    const before = await balancesOf(cfg.chainId, token, recips);
    setStatus("signing");
    try {
      const r = await bundleChunkMinClient(chainKey, bundlerPullsBase(cfg) ? "bundleBuyV3LPFrom" : "bundleBuyV3LPMin", {
        token, recipients: recips, amounts: amts, minTokensOut: mins, feeBps: APP_SWAP_FEE_BPS,
        value: chunkValue(amts, APP_SWAP_FEE_BPS),
        gas: gasLimitFor(bundleGas(cfg.key).v3Chunk, recips.length, txGasCeiling(cfg.key).gas),
        onSent: () => setStatus("confirming"),
      });
      const after = await balancesOf(cfg.chainId, token, recips);
      return { tx: r.txHash, received: after.map((a, i) => a - before[i]) };
    } catch (e) {
      throw friendly(e);
    }
  };
}

/** Tokens each launch-tx wallet holds right after the launch (they were fresh). */
export async function readLaunchLegs(chainKey: string, token: Address, wallets: Address[]): Promise<bigint[]> {
  return balancesOf(getChain(chainKey).chainId, token, wallets);
}
