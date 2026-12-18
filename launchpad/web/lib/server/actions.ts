import "server-only";
import { elysiumWalletTokens } from "./elysiumWalletTokens";
import { STOCKS, findStock } from "@/lib/stocks";
import { rankHoldings } from "@/lib/portfolioRank";
import {
  type Address,
  type BaseError,
  AbiDecodingDataSizeTooSmallError,
  AbiDecodingZeroDataError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  getAddress,
  maxUint256,
  parseEther,
  parseUnits,
  parseEventLogs,
} from "viem";
import { clientsFor, devAccount, type ChainClients } from "./client";
import { getTokenLookup, launchedTokens, listTokens, type Socials } from "./read";
import { launchpadAbi } from "../generated/launchpad.abi";
import { padAbiForClient } from "../padShape";
import { routerAbi } from "../generated/router.abi";
import { wethAbi } from "../generated/weth.abi";
import { MULTICALL3, mapLimited } from "./cache";
import { swr } from "./swr";
import { FEATURED_TOKENS } from "../featuredTokens";
import { mirrorDeploymentFor } from "@/lib/mirrors";

const mintAbi = [
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
] as const;

function quoteMeta(c: ChainClients, addr: string) {
  const lc = addr.toLowerCase();
  return c.quotes.find((q) => q.address.toLowerCase() === lc) ?? { address: c.addr.weth, symbol: c.baseSymbol, decimals: c.baseDecimals };
}

// Make the dev wallet hold `amount` of the pairing asset: wrap native for WETH, or
// mint the mock stable (testnet faucet) for USDC/USDT.
async function ensureQuote(c: ChainClients, quote: Address, amount: bigint) {
  if (quote.toLowerCase() === c.addr.weth.toLowerCase()) return ensureWeth(c, amount);
  const bal = (await c.publicClient.readContract({ address: quote, abi: erc20Abi, functionName: "balanceOf", args: [devAccount.address] })) as bigint;
  if (bal >= amount) return;
  const sym = quoteMeta(c, quote).symbol;
  try {
    // mock stables expose a public mint() faucet; real quotes won't.
    const hash = await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: quote, abi: mintAbi, functionName: "mint", args: [devAccount.address, amount - bal] });
    await wait(c, hash);
  } catch {
    throw Object.assign(new Error(`Dev wallet needs ${sym} to buy this pair - fund ${devAccount.address} with ${sym} and retry.`), { status: 400 });
  }
}

// Serialize all dev-wallet writes per chain so overlapping requests can't grab the
// same nonce and drop each other's tx (the shared server signer has no queue).
const chainLocks = new Map<string, Promise<unknown>>();
function withChainLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chainLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chainLocks.set(key, next.catch(() => {}));
  return next;
}

// 20-minute deadline for dev-wallet trades (server clock).
function tradeDeadline(): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
}

// ---- slippage, mirrored from lib/client/exec.ts ----
// Deliberately duplicated rather than imported: exec.ts pulls in wagmi and is a client
// module, so importing it here would drag browser-only code into the server bundle. The
// two paths sign the SAME contracts, so the numbers must stay in lockstep - change one,
// change the other, or the fallback wallet and a connected wallet protect trades differently.
export const DEFAULT_SLIPPAGE_BPS = 200; // 2%
const MAX_SLIPPAGE_BPS = 5000; // 50% - past this the setting is not protection any more

export function clampSlippageBps(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_SLIPPAGE_BPS;
  const n = Math.round(v);
  if (n < 1) return 1; // 0 makes minOut == the quote exactly, which any rounding reverts
  return n > MAX_SLIPPAGE_BPS ? MAX_SLIPPAGE_BPS : n;
}

/** bigint only: a float here would round the guard the wrong way on dust amounts. */
const applySlippage = (out: bigint, bps: number) => (out * BigInt(10000 - clampSlippageBps(bps))) / 10000n;

const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

/** The live anti-snipe state on the token. Only element 0 (the rate in force now) is used
 *  here. Mirrors the same shape in lib/client/exec.ts. */
const antiSnipeAbi = [
  {
    type: "function", name: "antiSnipe", stateMutability: "view", inputs: [],
    outputs: [
      { name: "currentTax", type: "uint16" }, { name: "baseTax", type: "uint16" }, { name: "launchTax", type: "uint16" },
      { name: "timeLeft", type: "uint256" }, { name: "volumeLeft", type: "uint256" },
    ],
  },
] as const;

async function wait(c: ChainClients, hash: `0x${string}`) {
  return c.publicClient.waitForTransactionReceipt({ hash });
}

async function ensureWeth(c: ChainClients, amount: bigint) {
  const bal = (await c.publicClient.readContract({ address: c.addr.weth, abi: erc20Abi, functionName: "balanceOf", args: [devAccount.address] })) as bigint;
  if (bal < amount) {
    const hash = await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: c.addr.weth, abi: wethAbi, functionName: "deposit", value: amount - bal + parseEther("0.001") });
    await wait(c, hash);
  }
}

async function ensureApproval(c: ChainClients, token: Address, spender: Address, amount: bigint) {
  const cur = (await c.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [devAccount.address, spender] })) as bigint;
  if (cur < amount) {
    const hash = await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: token, abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] });
    await wait(c, hash);
  }
}

export async function launch(
  chainKey: string,
  name: string,
  symbol: string,
  description: string,
  mode: "V3LP" | "CURVE",
  category: "meme" | "utility",
  taxBps: number,
  lpMode: "lock" | "burn",
  launchTaxBps: number,
  launchTaxDuration: number,
  sector: string,
  utilityUrl: string,
  quote: string,
  socials: Socials,
  lockDurationSec: number,
  holdersBps: number,
  marketingBps: number,
  marketing: string,
  pitch: string,
  logo: string,
) {
  const c = clientsFor(chainKey);
  return withChainLock(c.cfg.key, async () => {
    const meta: Record<string, unknown> = { description, sector, utilityUrl };
    if (socials && Object.keys(socials).length) meta.socials = socials;
    if (pitch) meta.pitch = pitch;
    if (logo) meta.logo = logo;
    const params = {
      name,
      symbol,
      metadataURI: `data:application/json;utf8,${JSON.stringify(meta)}`,
      mode: mode === "CURVE" ? 1 : 0,
      category: category === "utility" ? 1 : 0,
      taxBps,
      lpMode: lpMode === "burn" ? 1 : 0,
      launchTaxBps,
      launchTaxDuration,
      quote: (quote && quote !== "" ? quote : "0x0000000000000000000000000000000000000000") as Address,
      lockDuration: Math.max(0, Math.floor(lockDurationSec || 0)),
      holdersBps,
      marketingBps,
      marketing: (marketing && marketing !== "" ? marketing : "0x0000000000000000000000000000000000000000") as Address,
    };
    const hash = await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: c.addr.launchpad, abi: launchpadAbi, functionName: "launch", args: [params] });
    const receipt = await wait(c, hash);
    const parsed = parseEventLogs({ abi: launchpadAbi, eventName: "Launched", logs: receipt.logs });
    const token = (parsed[0] as any)?.args?.token as Address;
    return { token: getAddress(token), txHash: hash };
  });
}

// CURVE tokens now claim their graduation pool at launch, so "no pool" no longer
// means "on the curve". Curve trading uses the launchpad iff mode==CURVE and not
// yet graduated; everything else (V3LP, graduated) trades via the router.
async function launchState(c: ChainClients, token: Address): Promise<{ onCurve: boolean; gradV2: boolean; quote: Address; baseTaxBps: number; launchTaxBps: number }> {
  const st = (await c.publicClient.readContract({
    address: c.addr.launchpad,
    abi: await padAbiForClient(c.publicClient, c.cfg.chainId, c.addr.launchpad), // lib/padShape.ts
    functionName: "getLaunch",
    args: [token],
  })) as { mode: number; graduated: boolean; gradV2?: boolean; quote: Address; baseTaxBps: number; launchTaxBps?: number };
  return {
    onCurve: st.mode === 1 && !st.graduated,
    gradV2: st.gradV2 === true,
    quote: st.quote,
    baseTaxBps: Number(st.baseTaxBps ?? 0),
    // The rate this launch OPENED at, used only to tell an unread `antiSnipe()` that is an
    // ANSWER from one that is an OUTAGE - see `creatorTaxBps`.
    launchTaxBps: Number(st.launchTaxBps ?? 0),
  };
}

/** The rate, and whether it was MEASURED. See `creatorTaxBps`. */
type LiveTax = { bps: bigint; measured: boolean };

/** Said by BOTH signers, byte for byte - see the same constant in lib/client/exec.ts. */
export const UNREAD_TAX_REFUSAL =
  "Could not read this launch's live creator tax, and this launch has an elevated one - pricing the trade off the base rate would revert it and cost you the gas, so it was not sent. Try again in a moment.";

/**
 * The creator tax in force RIGHT NOW, off the token itself, AND whether the chain said so.
 * Mirrors `creatorTaxBps` in lib/client/exec.ts, whose docstring carries the full argument
 * and the measured numbers.
 *
 * In one line: `catch { return base }` was a failed read handed back as a fully-formed
 * number, and that number is an input to `minOut`. It understates the tax, so it overstates
 * `out`, so `minOut` lands above anything the pad will pay - `Slippage()`, and the caller's
 * gas with it. The LAUNCH RECORD decides whether the fallback is legitimate: a launch the pad
 * recorded with no premium can only ever charge the base (`LaunchToken.currentTaxBps` returns
 * it outright), and that covers every pre-`antiSnipe()` token too. A launch WITH a premium is
 * unreadable rather than settled, and `trade()` refuses instead of guessing.
 *
 * Never cached. The anti-snipe window is exactly the period where this moves minute to
 * minute, and it is the one period where getting it wrong costs a trade.
 */
async function creatorTaxBps(c: ChainClients, token: Address, baseTaxBps: number, launchTaxBps: number): Promise<LiveTax> {
  try {
    const s = (await c.publicClient.readContract({
      address: token, abi: antiSnipeAbi, functionName: "antiSnipe",
    })) as readonly [number, number, number, bigint, bigint];
    return { bps: BigInt(s[0]), measured: true };
  } catch {
    return { bps: BigInt(baseTaxBps), measured: launchTaxBps <= baseTaxBps };
  }
}

/**
 * eth_call the exact function that is about to be signed, with minOut 0, and take its
 * return value as the quote - the only quote that prices the way the chain will, because
 * it is the same bytecode (platform fee, pool fee, creator tax, anti-snipe window, the
 * supply clamp on a graduating buy). Mirrors bindingOut() in lib/client/exec.ts.
 *
 * A silent 0 in the minOut slot is a standing invitation to sandwich the shared dev
 * wallet, so a trade that cannot be priced is REFUSED rather than signed unprotected.
 * Runs only after ensureQuote/ensureApproval, since the simulation moves real balances.
 *
 * `taxBps` IS NOT COSMETIC. A simulated number is only a valid minOut against the SAME
 * quantity the venue compares it to, and on one leg the return value is not that quantity:
 * `Launchpad.buy` RETURNS the gross curve output but checks `tokensOut - tax >= minTokensOut`
 * (Launchpad.sol:669-674). Quoting off the return there asks the pad to guarantee a number it
 * never pays, so the buy reverts with `Slippage()` for every token taxed above the tolerance -
 * at the 2% default, every taxed curve launch. `Launchpad.sell` and both `LaunchRouter` legs
 * return exactly what they check, so they pass 0 and net nothing.
 * Measured by signing: contracts/script/prove-write-path.mjs section 1.
 */
async function bindingOut(c: ChainClients, onCurve: boolean, side: "buy" | "sell", token: Address, amt: bigint, dl: bigint, taxBps = 0n): Promise<bigint> {
  let out: bigint;
  try {
    const sim = onCurve
      ? await c.publicClient.simulateContract({ account: devAccount, address: c.addr.launchpad, abi: launchpadAbi, functionName: side, args: [token, amt, 0n, dl] })
      : await c.publicClient.simulateContract({ account: devAccount, address: c.addr.router, abi: routerAbi, functionName: side, args: [token, amt, 0n, devAccount.address, dl] });
    out = sim.result as bigint;
  } catch (e: any) {
    // The simulation ran the code the transaction would have: if it reverted, the trade
    // was going to revert anyway, so pass that reason through instead of a generic one.
    // shortMessage ONLY - this is answered as a 4xx, and viem's full `message` carries the
    // RPC URL and request body, which apiFail's 5xx path exists to keep off the wire.
    console.error("[trade] simulate failed:", e);
    const why = typeof e?.shortMessage === "string" ? e.shortMessage : "the call could not be simulated";
    throw Object.assign(new Error(`Could not price this trade, so it was not sent (signing it would mean no slippage protection). ${why}`), { status: 400 });
  }
  if (taxBps > 0n) out -= (out * taxBps) / 10000n; // what the venue's own check compares against
  if (out <= 0n) throw Object.assign(new Error("This trade would return nothing at the current price - it was not sent."), { status: 400 });
  return out;
}

export async function trade(chainKey: string, tokenAddr: string, side: "buy" | "sell", amount: string, slippageBps?: number) {
  const c = clientsFor(chainKey);
  return withChainLock(c.cfg.key, async () => {
    const token = getAddress(tokenAddr) as Address;
    const { onCurve, gradV2, quote, baseTaxBps, launchTaxBps } = await launchState(c, token);
    // A launch that graduated onto a v2 PAIR cannot be traded from here. `LaunchRouter` is
    // v3-only - it would pass its own venue check (the pad's `poolOf` and the token's `pair`
    // agree on a v2 graduation too) and then call v3's `swap` selector on a pair, which
    // reverts. The connected-wallet path routes those through the chain's own v2 router
    // instead (lib/client/exec.ts); this shared dev wallet only ever serves local dev chains,
    // so the honest answer here is to say so rather than to burn a caller's gas on a certain
    // revert or to grow a second v2 route nothing in production reaches.
    if (gradV2) {
      throw Object.assign(
        new Error("This token graduated onto a Uniswap-v2 style pair - connect a wallet to trade it."),
        { status: 400 },
      );
    }
    const spender = onCurve ? c.addr.launchpad : c.addr.router;
    const dl = tradeDeadline();
    const slip = clampSlippageBps(slippageBps);

    let hash: `0x${string}`;
    let expectedOut: bigint;
    let minOut: bigint;
    if (side === "buy") {
      // buy amount is denominated in the pairing (quote) asset's units
      const amt = parseUnits(amount, quoteMeta(c, quote).decimals);
      if (amt === 0n) throw Object.assign(new Error("amount too small for this quote"), { status: 400 });
      await ensureQuote(c, quote, amt);
      await ensureApproval(c, quote, spender, amt);
      // Quote inside the chain lock and one block before signing, so no other dev-wallet
      // write can move the venue between the quote and the tx that depends on it. The curve
      // buy is the one leg whose return value is not the quantity its own check compares
      // against, so it is the one leg that needs the live tax - see bindingOut. Read AFTER
      // the approval for the same reason the quote is: as late as possible, and both axes
      // only ever decay, so a rate read here is never lower than the one at execution.
      //
      // ASKED FOR ON THIS LEG ONLY: the other three return exactly the quantity they check,
      // so the rate is not an input to their minOut and a failed read costs them nothing.
      let taxBps = 0n;
      if (onCurve) {
        const tax = await creatorTaxBps(c, token, baseTaxBps, launchTaxBps);
        // 400 AND NOT 503, which is the tempting answer and the wrong one. `apiFail` surfaces
        // the message on a 4xx and replaces every 5xx with a bare "trade failed", because a
        // 5xx there is a viem/RPC error whose text carries the node URL and the request body.
        // This message is an author-written constant with no such content, and its entire job
        // is to tell the trader why nothing was sent and that retrying will work - answered as
        // a 503 it would reach them as "trade failed". `bindingOut` below has used 400 for the
        // same class of refusal (a read the server could not make) since it was written.
        if (!tax.measured) throw Object.assign(new Error(UNREAD_TAX_REFUSAL), { status: 400 });
        taxBps = tax.bps;
      }
      expectedOut = await bindingOut(c, onCurve, "buy", token, amt, dl, taxBps);
      minOut = applySlippage(expectedOut, slip);
      hash = onCurve
        ? await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: c.addr.launchpad, abi: launchpadAbi, functionName: "buy", args: [token, amt, minOut, dl] })
        : await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: c.addr.router, abi: routerAbi, functionName: "buy", args: [token, amt, minOut, devAccount.address, dl] });
    } else {
      let amt = parseEther(amount); // sell amount is in TOKEN units (always 18-dec)
      // A "100%" sell is reconstructed from a displayed balance, which can round ABOVE the
      // true on-chain one; unclamped it would fail the simulation and refuse the whole trade.
      const bal = (await c.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [devAccount.address] })) as bigint;
      if (amt > bal) amt = bal;
      if (amt === 0n) throw Object.assign(new Error("nothing to sell"), { status: 400 });
      await ensureApproval(c, token, spender, amt);
      // Quote the CLAMPED amount - a quote for more tokens than are being sold would put
      // minOut above anything the trade can return and revert every dust sell.
      expectedOut = await bindingOut(c, onCurve, "sell", token, amt, dl);
      minOut = applySlippage(expectedOut, slip);
      hash = onCurve
        ? await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: c.addr.launchpad, abi: launchpadAbi, functionName: "sell", args: [token, amt, minOut, dl] })
        : await c.walletClient.writeContract({ chain: c.viemChain, account: devAccount, address: c.addr.router, abi: routerAbi, functionName: "sell", args: [token, amt, minOut, devAccount.address, dl] });
    }
    await wait(c, hash);
    return { txHash: hash, expectedOut: expectedOut.toString(), minOut: minOut.toString(), slippageBps: slip };
  });
}

/**
 * The ERC-20 reads a featured or tracked token needs. `erc20Abi` above carries only
 * balanceOf/allowance/approve, and asking viem for `symbol` against it throws
 * AbiFunctionNotFoundError BEFORE any request is sent - which the old catch read as "not an
 * ERC-20" and dropped, so a tracked token never appeared however much of it a wallet held.
 */
const tokenMetaAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

/** True only when the chain ANSWERED and the answer means "not an ERC-20 here". */
function notAnErc20(err: unknown): boolean {
  const walk = (err as BaseError | undefined)?.walk;
  if (typeof walk !== "function") return false;
  return !!(err as BaseError).walk(
    (x) =>
      x instanceof ContractFunctionZeroDataError ||
      x instanceof ContractFunctionRevertedError ||
      x instanceof AbiDecodingZeroDataError ||
      x instanceof AbiDecodingDataSizeTooSmallError,
  );
}

type TokenMeta = { symbol: string; name: string; decimals: number };
// A token's symbol/name/decimals never change: read once per process, not three calls per
// tracked token on every 8 s Portfolio poll. Bounded; oldest first out.
const trackedMetaCache = new Map<string, Promise<TokenMeta>>();
function trackedMeta(c: ChainClients, address: Address): Promise<TokenMeta> {
  const key = `${c.cfg.key}:${address.toLowerCase()}`;
  const hit = trackedMetaCache.get(key);
  if (hit) return hit;
  const read = <T>(functionName: "symbol" | "name" | "decimals") =>
    c.publicClient.readContract({ address, abi: tokenMetaAbi, functionName }) as Promise<T>;
  const p = Promise.all([read<string>("symbol"), read<string>("name"), read<number>("decimals")]).then(([symbol, name, decimals]) => ({
    symbol: String(symbol),
    name: String(name),
    decimals: Number(decimals),
  }));
  trackedMetaCache.set(key, p);
  // A failure is not remembered: the next poll asks again.
  p.catch(() => trackedMetaCache.get(key) === p && trackedMetaCache.delete(key));
  while (trackedMetaCache.size > 4000) trackedMetaCache.delete(trackedMetaCache.keys().next().value as string);
  return p;
}

/** symbol/name/decimals of many tokens in Multicall3 batches, into the trackedMeta cache (a token that does not decode
 *  is left out: trackedMeta reads it on its own). Never throws. */
async function primeTokenMeta(c: ChainClients, tokens: Address[]): Promise<void> {
  const todo = [...new Set(tokens.map((t) => t.toLowerCase()))].filter((t) => !trackedMetaCache.has(`${c.cfg.key}:${t}`)) as Address[];
  if (!todo.length) return;
  const fns = ["symbol", "name", "decimals"] as const;
  const calls = todo.flatMap((target) => fns.map((functionName) => ({ target, allowFailure: true, callData: encodeFunctionData({ abi: tokenMetaAbi, functionName }) })));
  const starts: number[] = [];
  for (let i = 0; i < calls.length; i += BALANCE_CHUNK) starts.push(i);
  const res = new Array<{ success: boolean; returnData: `0x${string}` } | undefined>(calls.length);
  await Promise.all(starts.map(async (start) => {
    try {
      const out = (await c.publicClient.readContract({ address: MULTICALL3, abi: AGGREGATE3_ABI, functionName: "aggregate3", args: [calls.slice(start, start + BALANCE_CHUNK)] })) as readonly { success: boolean; returnData: `0x${string}` }[];
      out.forEach((r, i) => { res[start + i] = r; });
    } catch { /* this batch's tokens fall back to trackedMeta */ }
  }));
  todo.forEach((t, j) => {
    try {
      const [sy, na, de] = fns.map((functionName, k) => {
        const r = res[j * 3 + k];
        if (!r?.success || r.returnData.length < 66) throw new Error("no answer");
        return decodeFunctionResult({ abi: tokenMetaAbi, functionName, data: r.returnData });
      });
      const meta: TokenMeta = { symbol: String(sy), name: String(na), decimals: Number(de) };
      if (!Number.isInteger(meta.decimals) || meta.decimals < 0 || meta.decimals > 36) return;
      trackedMetaCache.set(`${c.cfg.key}:${t.toLowerCase()}`, Promise.resolve(meta));
    } catch { /* left to trackedMeta */ }
  });
  while (trackedMetaCache.size > 4000) trackedMetaCache.delete(trackedMetaCache.keys().next().value as string);
}

/** How many held-token rows one wallet answer carries at most (the rest: `more`). */
const HOLDINGS_MAX = 300;

export interface WalletInfo {
  address: string;
  ethBalance: number | null;
  wethBalance: number | null;
  baseSymbol: string;
  nativeSymbol: string;
  /** `external`: not a launch from our pads (a featured or tracked token). */
  holdings: { address: string; symbol: string; name: string; balance: number; external?: boolean; href?: string; icon?: string; logo?: string; priceUsd?: number | null; liqUsd?: number | null }[];
  /** held tokens left out of `holdings` after ranking (dust / unpriced past the list's size cap; lib/portfolioRank.ts) */
  more?: number;
  /** Reads that did not answer. A partial wallet is still useful and must not become a 500. */
  unread: ("native" | "base" | "holdings")[];
}

// Multicall3 aggregate3, called DIRECTLY (not viem's `multicall`) for the reason lib/server/backing.ts
// gives: viem's allowFailure reports a NETWORK error as `failure` on every leg, identical to "this leg
// reverted", and a tracked row whose leg reverted is dropped silently as not-an-ERC-20. Called this
// way a transport error throws (every leg unread) and `success: false` can only mean the leg itself.
const AGGREGATE3_ABI = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "view",
    inputs: [{ name: "calls", type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }],
    outputs: [{ name: "returnData", type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }],
  },
] as const;
// Legs per eth_call: ~10k gas each keeps a chunk near 4M gas, far under Arc's 2^24 per-call cap.
const BALANCE_CHUNK = 400;
/** A balance, or why there is none: `answered` = the chain answered and it is not a balance (a revert,
 *  no code, short output); otherwise the read did not get an answer (throttled, unreachable). */
type BalanceLeg = { bal: bigint } | { bal: null; answered: boolean };

/** balanceOf(who) on every token in ONE eth_call per BALANCE_CHUNK tokens (was one call per token,
 *  two at a time: 2 + N requests per Portfolio poll, which exhausted Arc's public RPC at ~20-50 open
 *  portfolios). A chain with no Multicall3 at the canonical address falls back to the old reads. */
async function balancesOf(c: ChainClients, all: Address[], who: Address): Promise<BalanceLeg[]> {
  // One leg per distinct token: tracking the base asset itself (Arc USDC's 0x3600 face) reuses its leg.
  const slot = new Map<string, number>();
  const tokens: Address[] = [];
  for (const t of all) if (!slot.has(t.toLowerCase())) { slot.set(t.toLowerCase(), tokens.length); tokens.push(t); }
  const callData = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const out = new Array<BalanceLeg>(tokens.length);
  const starts: number[] = [];
  for (let i = 0; i < tokens.length; i += BALANCE_CHUNK) starts.push(i);
  await Promise.all(starts.map(async (start) => {
    const slice = tokens.slice(start, start + BALANCE_CHUNK);
    let res: readonly { success: boolean; returnData: `0x${string}` }[];
    try {
      res = (await c.publicClient.readContract({
        address: MULTICALL3,
        abi: AGGREGATE3_ABI,
        functionName: "aggregate3",
        args: [slice.map((target) => ({ target, allowFailure: true, callData }))],
      })) as readonly { success: boolean; returnData: `0x${string}` }[];
    } catch (err) {
      if (!notAnErc20(err)) { slice.forEach((_, i) => { out[start + i] = { bal: null, answered: false }; }); return; }
      // No Multicall3 here (the call hit an address with no code): one read per token, as before.
      const one = await mapLimited(slice, 2, (t) =>
        (c.publicClient.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] }) as Promise<bigint>).then(
          (bal): BalanceLeg => ({ bal }),
          (e): BalanceLeg => ({ bal: null, answered: notAnErc20(e) }),
        ));
      one.forEach((l, i) => { out[start + i] = l; });
      return;
    }
    res.forEach((r, i) => {
      // A uint256 is the first 32 bytes; empty output is what an address with no code answers.
      out[start + i] = r.success && r.returnData.length >= 66 ? { bal: BigInt(r.returnData.slice(0, 66)) } : { bal: null, answered: true };
    });
  }));
  return all.map((t) => out[slot.get(t.toLowerCase())!]);
}

export async function walletInfo(chainKey: string, forAddress?: string, tracked: `0x${string}`[] = []): Promise<WalletInfo> {
  const c = clientsFor(chainKey);
  // Default: the server dev wallet (the no-wallet fallback). A connected user passes
  // their own address so the portfolio shows THEIR holdings, not the dev wallet's.
  const who = (forAddress && /^0x[0-9a-fA-F]{40}$/.test(forAddress) ? getAddress(forAddress) : devAccount.address) as Address;
  const baseDiv = 10 ** c.baseDecimals;
  // Public RPCs often throttle ONE read while the others still answer. The previous
  // Promise.all turned that into an all-or-nothing 500, blanking Portfolio even when the
  // native balance and cached token identities were available. Settle each leg and publish
  // exactly which values are unknown instead.
  const [ethResult, tokenResult] = await Promise.allSettled([
    c.publicClient.getBalance({ address: who }),
    launchedTokens(chainKey),
  ]);

  const unread: WalletInfo["unread"] = [];
  const eth = ethResult.status === "fulfilled" ? ethResult.value : null;
  const tokens = tokenResult.status === "fulfilled" ? tokenResult.value : [];
  if (eth === null) unread.push("native");
  if (tokenResult.status === "rejected") unread.push("holdings");

  // Featured tokens (e.g. PAD on Arc) and the ones a person tracks by address: not launches
  // from our pads, so their decimals and names are read here, never assumed.
  const known = new Set(tokens.map((t) => t.address.toLowerCase()));
  const featured = FEATURED_TOKENS[chainKey] ?? [];
  // Elysium: every token from ANY launchpad the wallet has received (the ElysPad indexer's per-wallet list,
  // lib/server/elysiumWalletTokens.ts), not only our pad's launches. An unfinished or failed read leaves the holdings partial.
  const found = c.cfg.key === "elysium-mainnet" && forAddress
    ? await elysiumWalletTokens(who).catch(() => null)
    : { tokens: [] as Address[], complete: true, stats: new Map<string, { priceUsd: number | null; liqUsd: number | null }>() };
  const extra = [
    ...featured.map((f) => ({ address: f.address, meta: f as { symbol: string; name: string; decimals: number } | null, lookup: true })),
    ...tracked.map((a) => ({ address: a, meta: null as { symbol: string; name: string; decimals: number } | null, lookup: true })),
    // (not one of our launches: those are in `tokens` above and filtered out below, so no per-row launch lookup)
    ...(found?.tokens ?? []).map((a) => ({ address: a, meta: null as { symbol: string; name: string; decimals: number } | null, lookup: false })),
    // Robinhood: the tokenized stocks /stocks sells (lib/stocks.ts, every address verified on chain), with their own
    // symbol/name/decimals: the Stocks tab only ever listed one the person had tracked by hand (2026-11-11)
    ...(c.cfg.key === "robinhood" ? STOCKS.filter((st) => st.chain === "robinhood").map((st) => ({ address: st.address as `0x${string}`, meta: { symbol: st.symbol, name: st.name, decimals: st.decimals } as { symbol: string; name: string; decimals: number } | null, lookup: false })) : []),
  ].filter((e) => {
    const k = e.address.toLowerCase();
    if (known.has(k)) return false;
    known.add(k);
    return true;
  });
  // Uni stocks (UniTSLA…) on a chain that has them, linked to their desk.
  const mirrors = (mirrorDeploymentFor(c.cfg.chainId)?.stocks ?? []).filter((m) => !known.has(m.token.toLowerCase()));

  // Every balance in one batch: the base asset, our launches, featured/tracked tokens, Uni stocks.
  const legs = await balancesOf(c, [c.addr.weth, ...tokens.map((t) => t.address), ...extra.map((e) => e.address), ...mirrors.map((m) => m.token)] as Address[], who);
  const wethLeg = legs[0];
  const tokenLegs = legs.slice(1, 1 + tokens.length);
  const extraLegs = legs.slice(1 + tokens.length, 1 + tokens.length + extra.length);
  const mirrorLegs = legs.slice(1 + tokens.length + extra.length);
  const weth = wethLeg.bal;
  if (weth === null) unread.splice(eth === null ? 1 : 0, 0, "base");

  const holdings: WalletInfo["holdings"] = [];
  // A failed token balance marks the holdings section partial without hiding every balance that did answer.
  let missedHolding = false;
  tokens.forEach((t, i) => {
    const bal = tokenLegs[i].bal;
    if (bal === null) missedHolding = true;
    else if (bal > 0n) holdings.push({ address: t.address, symbol: t.symbol, name: t.name, balance: Number(bal) / 1e18 });
  });
  // The held rows' symbol/name/decimals in a few Multicall3 batches, not 3 reads each: an Elysium wallet can have received
  // thousands of tokens (the indexer's list for one: 3,286), and per-row reads ran the wallet answer past the proxy's 60 s
  // (502). What a batch cannot decode falls back to the per-token read below.
  await primeTokenMeta(c, extra.filter((e, i) => !e.meta && (extraLegs[i].bal ?? 0n) > 0n).map((e) => e.address as Address));
  const extraRows = await Promise.all(extra.map(async (e, i) => {
    const leg = extraLegs[i];
    if (leg.bal === null) {
      // Only an ANSWER that this address is not an ERC-20 (no code, a revert, undecodable
      // output) may drop a tracked row silently. A throttled or unreachable node said nothing
      // about the token, so the holdings section is reported as partial instead.
      if (e.meta || !leg.answered) missedHolding = true;
      return null;
    }
    const bal = leg.bal;
    if (bal <= 0n) return null;
    const meta = e.meta ?? (await trackedMeta(c, e.address).catch((err) => {
      if (!notAnErc20(err)) missedHolding = true;
      return null;
    }));
    if (!meta) return null;
    // A featured token can be one of our own launches (PAD is, on Arc's pad v3): it then opens
    // its launch page, not the terminal. Asked only when the launch list above missed it (a
    // refused read there), from the single-token cache, and never held on for long.
    const ours = e.lookup && await Promise.race([
      getTokenLookup(chainKey, e.address).then((l) => l.state === "ok").catch(() => false),
      new Promise<boolean>((r) => setTimeout(() => r(false), 1_500)),
    ]);
    const st = found?.stats?.get(e.address.toLowerCase());
    // On Elysium the token page itself trades any launchpad's token (ElysiumTokenPanel): open that, not the terminal
    const elysHref = c.cfg.key === "elysium-mainnet" && !ours ? { href: `/token/${getAddress(e.address)}?chain=elysium-mainnet` } : {};
    return { address: getAddress(e.address), symbol: meta.symbol, name: meta.name, balance: Number(formatUnits(bal, meta.decimals)), ...(ours ? {} : { external: true }), ...elysHref, ...(st ? { priceUsd: st.priceUsd, liqUsd: st.liqUsd } : {}) };
  }));
  for (const r of extraRows) if (r) holdings.push(r);
  mirrors.forEach((m, i) => {
    const bal = mirrorLegs[i].bal;
    if (bal === null) { missedHolding = true; return; }
    if (bal > 0n) holdings.push({ address: m.token, symbol: m.mirrorSymbol, name: m.mirrorName, balance: Number(formatUnits(bal, m.decimals)), external: true, href: `/stocks/arc?a=${encodeURIComponent(m.symbol)}`, icon: m.icon ?? undefined });
  });
  if ((missedHolding || !found?.complete) && !unread.includes("holdings")) unread.push("holdings");
  // Our launches' own logos (from the cached launch list; never held on for long - a row without one
  // draws its generated mark).
  if (holdings.some((h) => !h.icon && !h.external)) {
    const list = await Promise.race([listTokens(chainKey).catch(() => []), new Promise<[]>((r) => setTimeout(() => r([]), 1_500))]);
    const logos = new Map(list.filter((t) => t.logo).map((t) => [t.address.toLowerCase(), t.logo]));
    for (const h of holdings) { const l = logos.get(h.address.toLowerCase()); if (l && !h.icon) h.logo = l; }
  }

  // A wallet that received thousands of tokens (Elysium airdrop spam): ranked (lib/portfolioRank.ts), and only the
  // first HOLDINGS_MAX kept in the answer; the rest are counted in `more` (a 3,286-row answer was ~650 KB).
  let more = 0;
  if (holdings.length > HOLDINGS_MAX) {
    const { shown, hidden } = rankHoldings(holdings.map((h) => ({ ...h, stock: !!h.icon || !!findStock(c.cfg.key, h.address) })));
    const kept = [...shown, ...hidden].slice(0, HOLDINGS_MAX).map(({ valueUsd: _v, stock: _s, ...h }) => h);
    more = holdings.length - kept.length;
    holdings.splice(0, holdings.length, ...kept);
  }

  return {
    ...(more ? { more } : {}),
    address: getAddress(who),
    ethBalance: eth === null ? null : Number(eth) / 1e18, // native is 18-dec on all supported nodes
    wethBalance: weth === null ? null : Number(weth) / baseDiv,
    baseSymbol: c.baseSymbol,
    nativeSymbol: c.nativeSymbol,
    holdings,
    unread,
  };
}

/** A partial read: handed back to its callers but never kept, so the next poll asks again. */
class PartialWallet extends Error {
  readonly wallet: WalletInfo;
  constructor(wallet: WalletInfo) { super("partial wallet read"); this.wallet = wallet; }
}
/** How long one wallet's portfolio is reused: N tabs, devices or a burst of polls of the same wallet on
 *  the same chain cost one upstream read per window, and concurrent ones share the read in flight. */
export const WALLET_FRESH_MS = 10_000;

/** walletInfo behind a short per-(wallet, chain, tracked set) cache with single-flight (lib/server/swr).
 *  Only complete answers are kept. The no-address dev-wallet fallback is never cached: TradePanel re-reads
 *  it right after a server-side trade and must see the new balance. */
export async function walletInfoCached(chainKey: string, forAddress?: string, tracked: `0x${string}`[] = []): Promise<WalletInfo> {
  if (!forAddress || !/^0x[0-9a-fA-F]{40}$/.test(forAddress)) return walletInfo(chainKey, forAddress, tracked);
  const set = [...new Set(tracked.map((t) => t.toLowerCase()))].sort().join(",");
  const key = `wallet:${chainKey}:${forAddress.toLowerCase()}:${set}`;
  try {
    return await swr(key, WALLET_FRESH_MS, WALLET_FRESH_MS, async () => {
      const w = await walletInfo(chainKey, forAddress, tracked);
      if (w.unread.length) throw new PartialWallet(w);
      return w;
    });
  } catch (e) {
    if (e instanceof PartialWallet) return e.wallet;
    throw e;
  }
}
