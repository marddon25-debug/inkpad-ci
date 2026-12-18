"use client";
// THE ARC ROUTE FINDER for /swap: every venue on Arc, asked at once, the best fill wins. The swap page used to ask
// Uniswap v3 only, so a token that trades anywhere else (a UniPad v4 launch, a curve, a UniPool, another launchpad's
// v4 pool) showed "No route" while a venue could fill it. Venues, each an adapter that quotes and knows how to trade:
//
//   unipad   a UniPad pad token (curve / v3 LaunchRouter / v4 PadV4Venue / graduated pair) <-> its USDC, through the
//            app's own trade path (lib/client/exec.ts): same fees, same STRICT transfer-tax checks as the token page;
//   v4       any v4 pool we can name the key of (the token's pad venue, an AS/Dyn launcher venue, its UniPool), priced
//            by Uniswap's V4Quoter (which runs the pool's hook, so hook fees are in the number) and traded through
//            UniRouter - including token -> USDC -> token in ONE transaction;
//   unipool  a UniPool's best book + pool split (UniBook);
//   kyber    KyberSwap's Arc aggregator for everything else (Argus, Peach, Faze, Uniswap v2/v3/v4 pools, other DEXes),
//            with the platform fee charged inside the swap. Kyber prices the pool's output and knows nothing of a
//            token's transfer tax, so that is read and applied here, strictly: an unreadable tax refuses the route.
//
// Every route's output is NET of every fee (platform, pool, hook, transfer tax): routes compare like for like.
import { call, readContract, writeContract, waitForTransactionReceipt, sendTransaction, getAccount, switchChain } from "wagmi/actions";
import { encodeFunctionData, erc20Abi, formatUnits, getAddress, parseAbi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { SWAP_DEADLINE_S } from "@/lib/autoSlippage";
import { sendBatch, type BatchCall } from "@/lib/client/batchCalls";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, requireChain } from "@/lib/chains";
import { quoteTrade, tradeClient, fastVenueOf, launchQuoteOf } from "@/lib/client/exec";
import { ARC_V4_VENUE_ABI } from "@/lib/client/arcV4Launch";
import { PAD_FEE_ROUTER_ABI } from "@/lib/feeRouter";
import { UNI_PAIR_MIN_USDC, buyWithUsdcViaUni, sellForUsdcViaUni, uniPairOf } from "@/lib/client/uniPairBuy";
import { buyInstant, instantQuote, instantSellQuote, sellInstant } from "@/lib/client/mirrorRoute";
import { mirrorByAddress, mirrorDeploymentFor } from "@/lib/mirrors";
import { getUniRouter } from "@/lib/client/arcContractsClient";
import { arcTokenLauncher } from "@/lib/client/arcTokenLauncher";
import { isRevert } from "@/lib/client/rpcErrors";
import { usdcAllowanceOverride } from "@/lib/arcUsdcAllowance";
import { readUniPool, quoteBest, tradeBest } from "@/lib/client/unipool";
import { HOP_V3, UNI_ROUTER_ABI, applySlippage, externalHop, restateFee, routeFlags, v4Hop, venueHop, F_MEASURE_OUT, type Hop, type Leg, type Route } from "@/lib/fastRouter/route";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const ZERO_ADDR: Address = "0x0000000000000000000000000000000000000000";
const USDC = getAddress(ARC_MAINNET_USDC);
const FEE_WALLET: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";
const V4_QUOTER: Address = "0x8dc178efb8111bb0973dd9d722ebeff267c98f94";
const KYBER = "https://aggregator-api.kyberswap.com/arc/api/v1";
const KYBER_HDR = { "x-client-id": "unipad", accept: "application/json" };
/** The platform fee every non-UniPad route charges (the app fee; UniPad venues charge their own on chain). */
export const ROUTE_FEE_BPS = 30;
const ADAPTER_TIMEOUT_MS = 6_000;

const KEY_T = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const V4Q_ABI = parseAbi([`function quoteExactInputSingle((${KEY_T} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) view returns (uint256 amountOut, uint256 gasEstimate)`]);
const VENUE_KEY_ABI = parseAbi([`function keyOf(address token) view returns (${KEY_T})`]);
const TAX_ABI = parseAbi(["function currentTaxBps() view returns (uint16)"]);

type PoolKeyT = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };

export interface ArcRoute {
  id: "unipad" | "v4" | "unipool" | "kyber";
  /** Shown to the user: where it trades. */
  label: string;
  /** e.g. "USDC → TEST10 on its UniPad v4 pool" or "2 hops via USDC". */
  detail: string;
  /** What lands in the wallet, after every fee and the transfer tax. */
  amountOut: bigint;
  /** The platform fee this route charges, bps (shown as its own line). */
  feeBps: number;
  /** The output token's transfer tax applied to amountOut, bps. */
  taxBps: number;
  /** Other costs already in amountOut, each its own fee line (e.g. the instant Uni-stock buy's spread). */
  extraFees?: { label: string; bps: number }[];
  /** Sign and send. `minOut` is on what LANDS (net); returns the tx hash. */
  run: (minOut: bigint, slippageBps: number) => Promise<Hex>;
}

const withTimeout = <T,>(p: Promise<T>, ms = ADAPTER_TIMEOUT_MS) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

const r = <T,>(address: Address, abi: any, functionName: string, args: readonly unknown[] = []) =>
  readContract(wagmiConfig, { chainId: CHAIN_ID, address, abi, functionName, args } as never) as Promise<T>;

/** A token's transfer tax right now, bps. A REVERT = no such getter = no tax; a TRANSPORT failure throws: an unknown
 *  tax must never become 0 (a floor set off an untaxed quote is unreachable and every swap reverts). */
async function taxOf(token: Address): Promise<number> {
  if (getAddress(token) === USDC) return 0;
  try {
    return Number(await r<number>(token, TAX_ABI, "currentTaxBps"));
  } catch (e) {
    if (isRevert(e)) return 0;
    throw new Error("Could not read this token's transfer tax.");
  }
}

async function wallet(): Promise<Address> {
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  if (a.chainId !== CHAIN_ID && a.connector) await switchChain(wagmiConfig, { chainId: CHAIN_ID, connector: a.connector });
  return a.address;
}

/** The approval (only when short) and the trade as ONE prompt where the wallet batches atomically (EIP-5792), else in
 *  order. The trade is eth_called first: as is when the allowance is already there, and for a USDC input with the
 *  allowance overridden in the call, so a first-time buy is checked too. (A token input without its allowance can't
 *  be checked before the approval exists; an atomic batch then reverts as a whole, spending nothing.) */
// ALWAYS an exact approval (audit R5T-2): an unlimited approval to a router whose admin can allow new call targets is
// a standing risk for every user who ever traded; an exact one is used up by the trade it was made for.
async function approveAndSend(me: Address, tokenIn: Address, spender: Address, amountIn: bigint, trade: BatchCall): Promise<Hex> {
  const have = await r<bigint>(tokenIn, erc20Abi, "allowance", [me, spender]);
  const short = have < amountIn;
  if (!short || tokenIn === USDC) {
    const why = await simulate(me, trade.to, trade.data, trade.value ?? 0n, short ? spender : undefined);
    if (why) throw refused(why);
  }
  const calls: BatchCall[] = [];
  if (short) calls.push({ to: tokenIn, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amountIn] }) });
  calls.push(trade);
  return sendBatch(CHAIN_ID, me, calls);
}

/** eth_call the exact transaction from the wallet that will sign it. A REVERT means the route cannot fill (e.g. a
 *  launchpad hook that requires the swapper to be the recipient refuses an aggregator's executor): never offer or send
 *  it. A transport failure is not a verdict (`null`). */
async function simulate(from: Address, to: Address, data: Hex, value = 0n, usdcSpender?: Address): Promise<string | null> {
  try {
    await call(wagmiConfig, { chainId: CHAIN_ID, account: from, to, data, value, stateOverride: usdcSpender ? usdcAllowanceOverride(from, usdcSpender) : undefined } as never);
    return null;
  } catch (e) {
    if (!isRevert(e)) return null;
    const m = (e as { shortMessage?: string; details?: string })?.details ?? (e as Error)?.message ?? "";
    return m.replace(/^execution reverted:?\s*/i, "") || "reverted";
  }
}

/** Pre-offer check of a USDC-paid route from the connected wallet: true = it would revert (drop it). Only a wallet that
 *  holds the USDC is a fair test; no wallet, no balance or a transport failure = no verdict (false). */
async function revertsForBuyer(amountIn: bigint, to: Address, data: (me: Address) => Hex): Promise<boolean> {
  const me = getAccount(wagmiConfig).address;
  if (!me) return false;
  const bal = await r<bigint>(USDC, erc20Abi, "balanceOf", [me]).catch(() => 0n);
  if (bal < amountIn) return false;
  return !!(await simulate(me, to, data(me), 0n, to));
}

const refused = (why: string) => new Error(`This route would fail on chain (${why.slice(0, 80)}), so it was not sent. Pick another route.`);

// ───────────────────────── unipad: the app's own pad trade path ─────────────────────────

async function unipadRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint, decIn: number, symbols: { in: string; out: string }): Promise<ArcRoute | null> {
  const buy = tokenIn === USDC;
  const token = buy ? tokenOut : tokenIn;
  if (!buy && tokenOut !== USDC) return null;
  // only a launch quoted in USDC: a Uni-stock pair would read this USDC amount as stock units
  if ((await launchQuoteOf("arc-mainnet", token)) !== USDC) return null;
  const amount = formatUnits(amountIn, decIn);
  const q = await quoteTrade("arc-mainnet", token, buy ? "buy" : "sell", amount, true);
  if (q.receiveOut <= 0n) return null;
  return {
    id: "unipad", label: "UniPad", detail: `${symbols.in} → ${symbols.out} on the token's own UniPad market`,
    amountOut: q.receiveOut, feeBps: q.appFeeBps, taxBps: q.onchainLevyBps,
    run: async (_minOut, slippageBps) => (await tradeClient("arc-mainnet", token, buy ? "buy" : "sell", amount, { slippageBps })).txHash,
  };
}

// ───────────────────────── Arc launchers (AS / Dyn / v1 / Uni-stock Pair): the token's own PadV4Venue ─────────────────────────

const QUOTE_ONLY_USER: Address = "0x000000000000000000000000000000000000dEaD";
const VENUE_META_ABI = parseAbi(["function quoteOf(address) view returns (address)", "function feeRouter() view returns (address)"]);

/** A token launched by one of the Arc launchers trades on its launcher's PadV4Venue (through the venue's PadFeeRouter
 *  when it has one), exactly as on the token page (components/arc/ArcVenueTrade.tsx). Priced by the V4Quoter on the
 *  venue's own pool key (hook fees included), less the router's on-chain app fee. A token paired with a Uni stock is
 *  bought with USDC in two steps: the instant Uni-stock buy, then the token with what arrived (lib/client/uniPairBuy). */
async function launcherRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint, symbols: { in: string; out: string }): Promise<ArcRoute | null> {
  // The launched token is tokenOut on a buy (paid in USDC or in its own quote, e.g. a Uni stock), tokenIn on a sell.
  const chain = requireChain("arc-mainnet");
  const outOwner = tokenOut === USDC ? null : await arcTokenLauncher(tokenOut, chain).catch(() => null);
  const buy = !!outOwner;
  const token = buy ? tokenOut : tokenIn;
  const o = outOwner ?? (tokenIn === USDC ? null : await arcTokenLauncher(tokenIn, chain).catch(() => null));
  if (!o) return null;
  const [quoteRaw, frRaw, keyRaw] = await Promise.all([
    r<Address>(o.venue, VENUE_META_ABI, "quoteOf", [token]),
    r<Address>(o.venue, VENUE_META_ABI, "feeRouter").catch(() => ZERO_ADDR),
    r<PoolKeyT>(o.venue, VENUE_KEY_ABI, "keyOf", [token]),
  ]);
  const quote = getAddress(quoteRaw);
  const router = /^0x0{40}$/i.test(frRaw) ? null : getAddress(frRaw);
  const feeBps = router ? Number(await r<number>(router, PAD_FEE_ROUTER_ABI, "appFeeBps")) : 0;
  const key: PoolKeyT = { currency0: getAddress(keyRaw.currency0), currency1: getAddress(keyRaw.currency1), fee: Number(keyRaw.fee), tickSpacing: Number(keyRaw.tickSpacing), hooks: getAddress(keyRaw.hooks) };
  const taxBps = await taxOf(tokenOut);
  const net = (x: bigint) => { const y = x - (x * BigInt(feeBps)) / 10_000n; return y - (y * BigInt(taxBps)) / 10_000n; };
  const dl = () => BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_S);

  // Straight through the pool: USDC-quoted launches, or a Uni-stock pair traded in that stock itself.
  if (quote === USDC || (buy ? tokenIn === quote : tokenOut === quote)) {
    if (buy ? tokenIn !== quote : tokenOut !== quote) return null;
    // the router's fee: off the USDC in on a buy, off the USDC out on a sell
    const poolIn = buy ? amountIn - (amountIn * BigInt(feeBps)) / 10_000n : amountIn;
    const poolOut = await v4Quote(key, tokenIn, poolIn);
    const out = buy ? poolOut - (poolOut * BigInt(taxBps)) / 10_000n : net(poolOut);
    if (out <= 0n) return null;
    return {
      id: "unipad", label: "UniPad", detail: `${symbols.in} → ${symbols.out} on the token's own UniPad market`, amountOut: out, feeBps, taxBps,
      run: async (minOut) => {
        const me = await wallet();
        // router buys spend USDC through the ROUTER; every sell is pulled by the VENUE
        const fn = buy ? "v4Buy" : "v4Sell";
        const data = router
          ? encodeFunctionData({ abi: PAD_FEE_ROUTER_ABI, functionName: fn, args: [o.venue, token, amountIn, minOut, me, dl()] })
          : encodeFunctionData({ abi: ARC_V4_VENUE_ABI, functionName: buy ? "buy" : "sell", args: [token, amountIn, minOut, me, dl()] } as never);
        const to = router ?? o.venue;
        return approveAndSend(me, tokenIn, router && buy ? router : o.venue, amountIn, { to, data });
      },
    };
  }

  // paired with a Uni stock, the USDC side: token -> stock on its pool, then the stock's instant sell to USDC
  if (!buy) {
    if (tokenOut !== USDC) return null;
    const pair = await uniPairOf("arc-mainnet", token);
    if (!pair || getAddress(pair.stock.token) !== quote) return null;
    const uniOut = net(await v4Quote(key, token, amountIn));
    if (uniOut <= 0n) return null;
    const sq = await instantSellQuote({ stock: pair.stock, amount: uniOut });
    if (sq.usdcOut <= 0n) return null;
    return {
      id: "unipad", label: `UniPad · via ${pair.stock.mirrorSymbol}`,
      detail: `${symbols.in} → ${pair.stock.mirrorSymbol} on its UniPad market → USDC (instant), two signatures`, amountOut: sq.usdcOut, feeBps, taxBps,
      run: async (_minOut, slippageBps) => {
        const res = await sellForUsdcViaUni({ token, pair, amount: amountIn, slippageBps });
        if (res.status !== "sold") throw new Error(res.note);
        return res.txHash;
      },
    };
  }
  // paired with a Uni stock: USDC -> stock (instant buy) -> token, for buys paid in USDC
  if (tokenIn !== USDC) return null;
  const pair = await uniPairOf("arc-mainnet", token);
  // the price is the same for anyone: a viewer with no wallet connected still sees the quote (signing needs one)
  const me = getAccount(wagmiConfig).address ?? QUOTE_ONLY_USER;
  if (!pair || getAddress(pair.stock.token) !== quote || amountIn < UNI_PAIR_MIN_USDC) return null;
  const iq = await instantQuote({ stock: pair.stock, usdcIn: amountIn, user: me });
  const uniIn = BigInt(iq.uniMin ?? iq.uniOut);
  const poolIn = uniIn - (uniIn * BigInt(feeBps)) / 10_000n;
  const poolOut = await v4Quote(key, quote, poolIn);
  const out = poolOut - (poolOut * BigInt(taxBps)) / 10_000n;
  if (out <= 0n) return null;
  return {
    id: "unipad", label: `UniPad · via ${pair.stock.mirrorSymbol}`,
    detail: `USDC → ${pair.stock.mirrorSymbol} (instant) → ${symbols.out} on its UniPad market, two signatures`, amountOut: out, feeBps, taxBps,
    // what the instant stock buy delivers under the stock's fair value (its fees + spread), already in `out`
    extraFees: [{ label: `Instant ${pair.stock.mirrorSymbol} buy`, bps: Math.max(0, Number(iq.underBps) || 0) }],
    run: async (_minOut, slippageBps) => {
      const res = await buyWithUsdcViaUni({ chainKey: "arc-mainnet", token, pair, usdcIn: amountIn, slippageBps });
      if (res.status !== "bought") throw new Error(res.note);
      return res.txHash;
    },
  };
}

// ───────────────────────── Uni stocks: USDC <-> the stock through UniPad's instant desk ─────────────────────────

/** USDC -> a Uni stock (the instant buy: one Arc payment, the stock lands in seconds) and back (the instant sell: one
 *  burn, USDC lands in seconds). The desk's own quote IS the price: fees and spread are in it (shown as one line). */
/** A venue that can't take this trade, with a reason worth showing (e.g. "Instant buys start at 5 USDC."): when NO
 *  route fills, the page shows it instead of a generic "No route". */
export class RouteNote extends Error {}

// USD per share of every Uni stock (the desk's home-chain price, /api/mirror/prices), cached a minute: the yardstick
// the instant desk's all-in cost (fees + spread + the relay's fixed cost) is measured against.
let stockPx: { at: number; p: Promise<Record<string, number>> } | null = null;
function stockPrices(): Promise<Record<string, number>> {
  if (stockPx && Date.now() - stockPx.at < 60_000) return stockPx.p;
  const p = fetch(withBase("/api/mirror/prices")).then((r) => r.json()).then((j) => (j?.prices ?? {}) as Record<string, number>);
  stockPx = { at: Date.now(), p };
  p.catch(() => { stockPx = null; });
  return p;
}
const allInBps = (got: number, fair: number) => (fair > 0 && got > 0 ? Math.max(0, Math.round((1 - got / fair) * 10_000)) : null);

/** USDC -> a Uni stock (the instant buy: one Arc payment, the stock lands in seconds) and back (the instant sell: one
 *  burn, USDC lands in seconds). The desk's quote IS the price; its ALL-IN cost against the stock's price (fees, spread
 *  and the relay's fixed cost, which dominates small trades: ~6% at 5 USDC, ~1% at 50) is shown as one fee line, with
 *  the effective price per share. */
async function stockRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint, symbols: { in: string; out: string }): Promise<ArcRoute | null> {
  void symbols;
  const buy = tokenIn === USDC;
  if (!buy && tokenOut !== USDC) return null;
  const m = mirrorByAddress(buy ? tokenOut : tokenIn);
  const dep = m ? mirrorDeploymentFor(m.chainId) : null;
  if (!m || !dep || m.chainId !== CHAIN_ID) return null;
  const quoteErr = (e: unknown) => new RouteNote(e instanceof Error && e.message.length < 160 ? e.message : `No instant ${buy ? "buy" : "sell"} of ${m.mirrorSymbol} right now.`);
  const price = (await stockPrices().catch(() => ({} as Record<string, number>)))[m.symbol] ?? 0;
  if (buy) {
    if (amountIn < UNI_PAIR_MIN_USDC) throw new RouteNote(`Instant ${m.mirrorSymbol} buys start at ${Number(UNI_PAIR_MIN_USDC) / 1e6} USDC.`);
    const iq = await instantQuote({ stock: m, usdcIn: amountIn, user: getAccount(wagmiConfig).address ?? QUOTE_ONLY_USER }).catch((e) => { throw quoteErr(e); });
    const out = BigInt(iq.uniMin ?? iq.uniOut);
    if (out <= 0n) return null;
    const usd = Number(amountIn) / 1e6, shares = Number(formatUnits(out, m.decimals));
    const cost = allInBps(shares, price > 0 ? usd / price : 0) ?? Math.max(0, Number(iq.underBps) || 0);
    return {
      id: "unipad", label: "UniPad instant",
      detail: `USDC → ${m.mirrorSymbol} through UniPad's instant desk (lands in ~${iq.seconds || 5} s) · $${(usd / shares).toLocaleString("en-US", { maximumFractionDigits: 2 })} per share${price > 0 ? ` vs $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : ""}`,
      amountOut: out, feeBps: 0, taxBps: 0, extraFees: [{ label: `Instant buy, all-in (fees, spread, relay)`, bps: cost }],
      run: async () => {
        const r = await buyInstant({ dep, stock: m, usdcIn: amountIn });
        if (r.status === "refunded") throw new Error(r.note ?? "The instant buy was refunded: your USDC is back.");
        if (!r.payTx) throw new Error(r.note ?? "The instant buy didn't go through.");
        return r.payTx;
      },
    };
  }
  const sq = await instantSellQuote({ stock: m, amount: amountIn }).catch((e) => { throw quoteErr(e); });
  if (sq.usdcOut <= 0n) return null;
  const shares = Number(formatUnits(amountIn, m.decimals)), usd = Number(sq.usdcOut) / 1e6;
  const cost = allInBps(usd, shares * price) ?? Math.max(0, Number(sq.underBps) || 0);
  return {
    id: "unipad", label: "UniPad instant",
    detail: `${m.mirrorSymbol} → USDC through UniPad's instant desk (lands in ~${sq.seconds || 10} s) · $${(usd / shares).toLocaleString("en-US", { maximumFractionDigits: 2 })} per share${price > 0 ? ` vs $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : ""}`,
    amountOut: sq.usdcOut, feeBps: 0, taxBps: 0, extraFees: [{ label: `Instant sell, all-in (fees, spread, relay)`, bps: cost }],
    run: async () => {
      const r = await sellInstant({ dep, stock: m, amount: amountIn });
      if (!r.burnTx) throw new Error(r.note ?? "The instant sell didn't go through.");
      return r.burnTx;
    },
  };
}

// ───────────────────────── v4: any pool we can name, through UniRouter ─────────────────────────

/** Every v4 pool key we know for a token against USDC: its pad venue, an Arc launcher venue, its UniPool. */
async function keysFor(token: Address): Promise<{ key: PoolKeyT; via: string }[]> {
  const out: { key: PoolKeyT; via: string }[] = [];
  const add = (k: any, via: string) => {
    if (!k || /^0x0{40}$/i.test(k.hooks ?? "") && Number(k.tickSpacing) === 0) return;
    const key = { currency0: getAddress(k.currency0), currency1: getAddress(k.currency1), fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) };
    if (![key.currency0, key.currency1].includes(USDC) || ![key.currency0, key.currency1].includes(getAddress(token))) return;
    if (!out.some((o) => JSON.stringify(o.key) === JSON.stringify(key))) out.push({ key, via });
  };
  await Promise.allSettled([
    fastVenueOf("arc-mainnet", token).then(async (v) => { if (v) add(await r(v.venue, VENUE_KEY_ABI, "keyOf", [token]), "UniPad v4 pool"); }),
    arcTokenLauncher(token, requireChain("arc-mainnet")).then(async (o) => { if (o) add(await r(o.venue, VENUE_KEY_ABI, "keyOf", [token]), "UniPad launch pool"); }),
    readUniPool(token).then((st) => { if (st.exists) add(st.key, "UniPool"); }),
  ]);
  return out;
}

async function v4Quote(key: PoolKeyT, tokenIn: Address, amountIn: bigint): Promise<bigint> {
  const zeroForOne = getAddress(tokenIn) === key.currency0;
  const [out] = await r<readonly [bigint, bigint]>(V4_QUOTER, V4Q_ABI, "quoteExactInputSingle", [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: "0x" }]);
  return out;
}

async function bestV4(token: Address, tokenIn: Address, amountIn: bigint): Promise<{ key: PoolKeyT; via: string; out: bigint } | null> {
  const keys = await keysFor(token);
  const quoted = await Promise.all(keys.map(async (k) => ({ ...k, out: await v4Quote(k.key, tokenIn, amountIn).catch(() => 0n) })));
  return quoted.filter((q) => q.out > 0n).sort((a, b) => (b.out > a.out ? 1 : -1))[0] ?? null;
}

// ───────────────────────── unipool: book + pool ─────────────────────────

async function unipoolRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint, symbols: { in: string; out: string }): Promise<ArcRoute | null> {
  if (tokenIn !== USDC && tokenOut !== USDC) return null;
  const buy = tokenIn === USDC;
  const st = await readUniPool(buy ? tokenOut : tokenIn);
  if (!st.exists) return null;
  const q = await quoteBest(st, buy, amountIn);
  if (q.out <= 0n) return null;
  const routerRaw = await getUniRouter();
  const feeBps = /^0x[0-9a-fA-F]{40}$/.test(routerRaw) ? Number(await r<number>(getAddress(routerRaw), UNI_ROUTER_ABI, "feeBps")) : ROUTE_FEE_BPS;
  const taxBps = await taxOf(tokenOut);
  let out = (q.out * BigInt(10_000 - feeBps)) / 10_000n;
  out -= (out * BigInt(taxBps)) / 10_000n;
  return {
    id: "unipool", label: q.bookShareBps ? "UniPool · book + pool" : "UniPool",
    detail: q.bookShareBps ? `${q.bookShareBps / 100}% from the order book, the rest from the pool` : `${symbols.in} → ${symbols.out} on its UniPool`,
    amountOut: out, feeBps, taxBps,
    run: async (_minOut, slippageBps) => tradeBest(st, buy, q, slippageBps),
  };
}

// ───────────────────────── THE GENERAL ROUTER: every route is one UniRouter.swap ─────────────────────────
//
// Each venue contributes PARTS - a list of UniRouter hops and what they pay for an input - and the composer joins them:
// one part when a side is USDC, "A -> USDC" + "USDC -> B" otherwise, or one aggregator hop for the whole way. However
// the route is put together, it executes as ONE `UniRouter.swap` (fee, min-out and transfer-tax checks in one place).

interface RouterInfo { at: Address; feeBps: number; version: bigint; kyber: boolean }
let routerCache: { at: number; p: Promise<RouterInfo | null> } | null = null;
function routerInfo(): Promise<RouterInfo | null> {
  if (routerCache && Date.now() - routerCache.at < 30_000) return routerCache.p;
  const p = (async () => {
    const raw = await getUniRouter();
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return null;
    const at = getAddress(raw);
    const [fee, version] = await Promise.all([
      r<number>(at, UNI_ROUTER_ABI, "feeBps"),
      r<bigint>(at, UNI_ROUTER_ABI, "VERSION").catch(() => 1n), // v1 has no VERSION()
    ]);
    const kyber = version >= 2n ? await r<boolean>(at, UNI_ROUTER_ABI, "isTarget", [KYBER_ROUTER]).catch(() => false) : false;
    return { at, feeBps: Number(fee), version, kyber };
  })();
  routerCache = { at: Date.now(), p };
  p.catch(() => { routerCache = null; });
  return p;
}

const KYBER_ROUTER: Address = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";

interface Part {
  hops: Hop[];
  out: bigint;
  via: string;
  /** an aggregator hop whose calldata is built at signing time (it must be the route's FIRST hop) */
  kyber?: { summary: unknown; tokenOut: Address };
  /** `out` is already net of the tokens' transfer taxes (the UniPad market's own quote): never taken twice */
  taxed?: boolean;
}

/** The token's own UniPad venue (LaunchRouter / PadV4Venue): buy with USDC or sell for USDC. Priced by the app's own
 *  estimate, restated without the fee router's cut (UniRouter charges its own, once). */
async function venuePart(token: Address, buy: boolean, amount: bigint): Promise<Part | null> {
  const v = await fastVenueOf("arc-mainnet", token);
  if (!v || getAddress(v.quote) !== USDC) return null;
  const q = await quoteTrade("arc-mainnet", token, buy ? "buy" : "sell", formatUnits(amount, buy ? 6 : 18), true);
  const out = restateFee(q.receiveOut, q.appFeeBps, 0);
  if (out <= 0n) return null;
  return { hops: [venueHop(v.venue, buy ? token : USDC, buy)], out, via: "UniPad market", taxed: true };
}

async function v4Part(token: Address, tokenIn: Address, amount: bigint): Promise<Part | null> {
  const b = await bestV4(token, tokenIn, amount);
  if (!b) return null;
  const tout = getAddress(tokenIn) === USDC ? token : USDC;
  return { hops: [v4Hop(tout, b.key.fee, b.key.tickSpacing, b.key.hooks)], out: b.out, via: b.via };
}

// A pair KyberSwap refused (a 4xx: it routes none of it) is not asked again for 5 minutes: each ask is a console error
// and a wasted round trip on every keystroke.
const kyberNo = new Map<string, number>();
async function kyberQuote(tokenIn: Address, tokenOut: Address, amount: bigint, extraQuery = ""): Promise<{ summary: any; out: bigint; venues: string[] } | null> {
  const pk = `${tokenIn}|${tokenOut}`.toLowerCase();
  if ((kyberNo.get(pk) ?? 0) > Date.now()) return null;
  const res = await fetch(`${KYBER}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amount}&gasInclude=true${extraQuery}`, { headers: KYBER_HDR, signal: AbortSignal.timeout(ADAPTER_TIMEOUT_MS) });
  if (res.status >= 400 && res.status < 500) { kyberNo.set(pk, Date.now() + 300_000); return null; }
  const q = await res.json();
  const summary = q?.data?.routeSummary;
  if (!summary?.amountOut) return null;
  const venues = [...new Set(((summary.route ?? []) as { exchange: string }[][]).flat().map((h) => h.exchange))].slice(0, 3);
  return { summary, out: BigInt(summary.amountOut), venues };
}

async function kyberPart(tokenIn: Address, tokenOut: Address, amount: bigint): Promise<Part | null> {
  const k = await kyberQuote(tokenIn, tokenOut, amount);
  if (!k) return null;
  return { hops: [], out: k.out, via: k.venues.length ? `KyberSwap (${k.venues.join(", ")})` : "KyberSwap", kyber: { summary: k.summary, tokenOut } };
}

const best = (ps: (Part | null)[]) => ps.filter((p): p is Part => !!p && p.out > 0n).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0] ?? null;

/** Every way to go `tin` -> `tout` where ONE side is USDC, best first. */
async function parts(tin: Address, tout: Address, amount: bigint, opts: { kyber: boolean; noKyberFor: Address[]; grossIn?: bigint }): Promise<Part[]> {
  const buy = tin === USDC;
  const token = buy ? tout : tin;
  const settled = await Promise.allSettled([
    // the UniPad market quotes the input BEFORE its transfer tax (its own quote takes it)
    withTimeout(venuePart(token, buy, opts.grossIn ?? amount)),
    withTimeout(v4Part(token, tin, amount)),
    opts.kyber && !opts.noKyberFor.includes(token) ? withTimeout(kyberPart(tin, tout, amount)) : Promise.resolve(null),
  ]);
  return settled.flatMap((x) => (x.status === "fulfilled" && x.value && x.value.out > 0n ? [x.value] : []))
    .sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0));
}

function generalRoute(ri: RouterInfo, tokenIn: Address, tokenOut: Address, amountIn: bigint, chain: Part[], symbols: { in: string; out: string }, taxIn: number, taxOut: number): ArcRoute {
  const sellToUsdc = tokenOut === USDC;
  let out = chain[chain.length - 1].out;
  if (sellToUsdc) out -= (out * BigInt(ri.feeBps)) / 10_000n;
  if (!chain[chain.length - 1].taxed) out -= (out * BigInt(taxOut)) / 10_000n;
  const via = chain.map((c) => c.via).join(" → ");
  const label = chain.length > 1 ? "UniRouter · 2 steps" : `UniRouter · ${chain[0].via}`;
  return {
    id: chain.some((c) => c.kyber) ? "kyber" : "v4", label,
    detail: chain.length > 1 ? `${symbols.in} → USDC → ${symbols.out} in one transaction (${via})` : `${symbols.in} → ${symbols.out} via ${via}`,
    amountOut: out, feeBps: ri.feeBps, taxBps: taxOut,
    run: async (minOut, slippageBps) => {
      const me = await wallet();
      // the first hop's input: net of the router fee (taken off the input) and of a taxed input's transfer tax
      const feeIn = sellToUsdc ? 0n : (amountIn * BigInt(ri.feeBps)) / 10_000n;
      let hopIn = amountIn - feeIn;
      hopIn -= (hopIn * BigInt(taxIn)) / 10_000n;
      const hops: Hop[] = [];
      for (const [i, c] of chain.entries()) {
        if (!c.kyber) { hops.push(...c.hops); continue; }
        if (i !== 0) throw new Error("An aggregator step can only open a route.");
        // calldata built now, for exactly what the router will hand it, delivering to the router itself
        const b = await fetch(`${KYBER}/route/build`, {
          method: "POST", headers: { ...KYBER_HDR, "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ routeSummary: { ...(c.kyber.summary as object), amountIn: String(hopIn) }, sender: ri.at, recipient: ri.at, slippageTolerance: slippageBps + taxOut, deadline: Math.floor(Date.now() / 1000) + SWAP_DEADLINE_S }),
        }).then((x) => x.json());
        const d = b?.data;
        if (!d?.data || getAddress(d.routerAddress ?? KYBER_ROUTER) !== KYBER_ROUTER) throw new Error("KyberSwap could not build this route. Try again.");
        hops.push(externalHop(KYBER_ROUTER, c.kyber.tokenOut, d.data as Hex));
      }
      const legs: Leg[] = [{ amountIn: 0n, hops }];
      const route: Route = {
        tokenIn, tokenOut, amountIn, minOut, to: me, deadline: BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_S), legs,
        flags: routeFlags(legs, { feeOnOut: sellToUsdc }) | (taxOut > 0 ? F_MEASURE_OUT : 0),
      };
      return approveAndSend(me, tokenIn, ri.at, amountIn, { to: ri.at, data: encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "swap", args: [route] }) });
    },
  };
}

/** The general routes: everything that can fill this trade, each as ONE UniRouter.swap. */
async function routerRoutes(tokenIn: Address, tokenOut: Address, amountIn: bigint, symbols: { in: string; out: string }, padTokenIn: boolean, padTokenOut: boolean): Promise<ArcRoute[]> {
  const ri = await routerInfo();
  if (!ri) return [];
  const [taxIn, taxOut] = await Promise.all([taxOf(tokenIn), taxOf(tokenOut)]);
  const sellToUsdc = tokenOut === USDC;
  let net = sellToUsdc ? amountIn : amountIn - (amountIn * BigInt(ri.feeBps)) / 10_000n;
  const grossIn = net;
  net -= (net * BigInt(taxIn)) / 10_000n;
  // a UniPad pad token trades on its own market only: a sell keeps its creator's tax, and its pool's hook refuses an
  // aggregator's executor ("sender != recipient")
  const noKyberFor = [...(padTokenIn ? [tokenIn] : []), ...(padTokenOut ? [tokenOut] : [])];
  const out: ArcRoute[] = [];
  if (tokenIn === USDC || tokenOut === USDC) {
    for (const p of await parts(tokenIn, tokenOut, net, { kyber: ri.kyber, noKyberFor, grossIn })) {
      out.push(generalRoute(ri, tokenIn, tokenOut, amountIn, [p], symbols, taxIn, taxOut));
    }
    return out;
  }
  // A -> B: (A -> USDC) + (USDC -> B), and the aggregator for the whole way
  const [firsts, direct] = await Promise.all([
    parts(tokenIn, USDC, net, { kyber: ri.kyber, noKyberFor, grossIn }),
    ri.kyber && !noKyberFor.length ? withTimeout(kyberPart(tokenIn, tokenOut, net)).catch(() => null) : Promise.resolve(null),
  ]);
  const first = firsts[0];
  if (first) {
    const second = best(await parts(USDC, tokenOut, first.out, { kyber: false, noKyberFor }));
    if (second) out.push(generalRoute(ri, tokenIn, tokenOut, amountIn, [first, second], symbols, taxIn, taxOut));
  }
  if (direct) out.push(generalRoute(ri, tokenIn, tokenOut, amountIn, [direct], symbols, taxIn, taxOut));
  return out;
}

// ───────────────────────── every other Arc DEX pool, quoted directly (not only through Kyber) ─────────────────────────
//
// Pools named from what they ARE, then priced on chain: Uniswap v3 (Arc's canonical factory, every fee tier, QuoterV2),
// and Uniswap v4 pools on the shared PoolManager (V4Quoter, which runs the hook: its fees and taxes are in the number):
// Argus launches (one hook per launch, read from the portal: Portal V5 -> USDC / 0x800000 / 200, Portal7 -> USDC / 10000
// / 200), the singleton launchpad hooks quoted in ERC-20 USDC (Peach, Foci, o1), and hookless pools on the standard
// tiers. Pools quoted in NATIVE USDC (Faze, Aka, Minara, Pools.trade) and in other assets stay with KyberSwap. Each
// fill executes as ONE UniRouter.swap (v3 / v4 hop), eth_called before it is signed.

const V3_FACTORY: Address = "0xf0dB7B58379503491D857dB50ac9ece64c653918";
const V3_QUOTER: Address = "0x7dfd4f31be6814d2906bde155c3e1b146eac1468";
const V3_TIERS = [100, 500, 3000, 10000] as const;
const ARGUS_V5: Address = "0xeed7559b8a6abf64427dc41cb5cc6400109c5d93";
const ARGUS_P7: Address = "0xb021be536808f551b31789422fd28a6c9c6e97da";
const PAD_HOOKS: { name: string; hook: Address }[] = [
  { name: "Peach", hook: "0x173c4bdd5cf95a935d2b5636c573c5f4df062044" },
  { name: "Foci", hook: "0xf847790b6fa5da300bb3f56f10d743e71e98e044" },
  { name: "o1", hook: "0x20eead6db6b3d0a4491e9073119dd0ebff166acc" },
];
const HOOKLESS = [[100, 1], [500, 10], [3000, 60], [10000, 200]] as const;
const ZERO_HOOK: Address = "0x0000000000000000000000000000000000000000";
const V3F_ABI = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const V3Q_ABI = parseAbi(["function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160, uint32, uint256)"]);
const ARGUS_HOOK_ABI = parseAbi(["function launchedAt() view returns (uint40)"]);

/** The Argus hook of `token` (identified by BEHAVIOUR: it answers launchedAt(); a word that doesn't is never a hook),
 *  with its pool fee. Portal V5 keeps the hook in word 0, Portal7 in word 4 (word 3 is the locker, 5 the splitter). */
async function argusKeys(token: Address): Promise<{ key: PoolKeyT; via: string; launchedAt: number }[]> {
  const word = async (portal: Address, i: number) => {
    const raw = await call(wagmiConfig, { chainId: CHAIN_ID, to: portal, data: `0x1f2d8550${token.slice(2).toLowerCase().padStart(64, "0")}` as Hex }).then((x) => x.data ?? "0x");
    if (raw.length < 2 + (i + 1) * 64) return null;
    const w = raw.slice(2 + i * 64, 66 + i * 64);
    return /^0{64}$/.test(w) ? null : getAddress(`0x${w.slice(24)}`);
  };
  const out: { key: PoolKeyT; via: string; launchedAt: number }[] = [];
  const [c0, c1] = BigInt(USDC) < BigInt(token) ? [USDC, token] : [token, USDC];
  await Promise.allSettled([
    [ARGUS_V5, 0, 0x800000, "Argus"] as const,
    [ARGUS_P7, 4, 10000, "Argus (Portal 7)"] as const,
  ].map(async ([portal, i, fee, via]) => {
    const hook = await word(portal, i);
    if (!hook) return;
    const launchedAt = Number(await r<number>(hook, ARGUS_HOOK_ABI, "launchedAt"));
    out.push({ key: { currency0: c0, currency1: c1, fee, tickSpacing: 200, hooks: hook }, via, launchedAt });
  }));
  return out;
}

interface DexPool { hop: Hop; out: bigint; via: string }

async function dexPools(token: Address, tokenIn: Address, tokenOut: Address, amount: bigint): Promise<DexPool[]> {
  const [c0, c1] = BigInt(USDC) < BigInt(token) ? [USDC, token] : [token, USDC];
  const v4keys: { key: PoolKeyT; via: string }[] = [
    ...PAD_HOOKS.map((p) => ({ key: { currency0: c0, currency1: c1, fee: 0, tickSpacing: 200, hooks: getAddress(p.hook) }, via: p.name })),
    ...HOOKLESS.map(([fee, ts]) => ({ key: { currency0: c0, currency1: c1, fee, tickSpacing: ts, hooks: ZERO_HOOK }, via: `Uniswap v4 ${fee / 10_000}%` })),
  ];
  const now = Date.now() / 1000;
  for (const a of await argusKeys(token).catch(() => [])) {
    // the opening surcharge (99% at second 0, 0 from second 3) is IN the quoter's number, but a floor set off an
    // in-window quote would authorise it: no route inside the window, with margin
    if (now - a.launchedAt >= 10) v4keys.push(a);
  }
  const v4 = v4keys.map(async (k): Promise<DexPool | null> => {
    const out = await v4Quote(k.key, tokenIn, amount).catch(() => 0n);
    return out > 0n ? { hop: v4Hop(tokenOut, k.key.fee, k.key.tickSpacing, k.key.hooks), out, via: k.via } : null;
  });
  const v3 = V3_TIERS.map(async (fee): Promise<DexPool | null> => {
    const pool = await r<Address>(V3_FACTORY, V3F_ABI, "getPool", [tokenIn, tokenOut, fee]);
    if (/^0x0{40}$/i.test(pool)) return null;
    const q = await r<readonly [bigint, bigint, number, bigint]>(V3_QUOTER, V3Q_ABI, "quoteExactInputSingle", [{ tokenIn, tokenOut, amountIn: amount, fee, sqrtPriceLimitX96: 0n }]).catch(() => null);
    if (!q || q[0] <= 0n) return null;
    return { hop: { kind: HOP_V3, pool: getAddress(pool), tokenOut, fee, tickSpacing: 0, hooks: ZERO_HOOK, hookData: "0x" }, out: q[0], via: `Uniswap v3 ${fee / 10_000}%` };
  });
  const settled = await Promise.allSettled([...v4, ...v3]);
  return settled.flatMap((x) => (x.status === "fulfilled" && x.value ? [x.value] : [])).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0));
}

/** Direct Arc DEX routes for a token that is NOT a UniPad launch (those trade on their own market), one side USDC.
 *  Executed through the registered UniRouter (v1 or v2: both run v3 and v4 hops). The best pool per venue is offered. */
async function dexRoutes(tokenIn: Address, tokenOut: Address, amountIn: bigint, symbols: { in: string; out: string }): Promise<ArcRoute[]> {
  if (tokenIn !== USDC && tokenOut !== USDC) return [];
  const raw = await getUniRouter();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return [];
  const at = getAddress(raw);
  const feeBps = Number(await r<number>(at, UNI_ROUTER_ABI, "feeBps"));
  const sellToUsdc = tokenOut === USDC;
  const token = sellToUsdc ? tokenIn : tokenOut;
  const [taxIn, taxOut] = await Promise.all([taxOf(tokenIn), taxOf(tokenOut)]);
  let net = sellToUsdc ? amountIn : amountIn - (amountIn * BigInt(feeBps)) / 10_000n;
  net -= (net * BigInt(taxIn)) / 10_000n;
  const pools = await dexPools(token, tokenIn, tokenOut, net);
  const seen = new Set<string>();
  const out: ArcRoute[] = [];
  for (const p of pools) {
    const venue = p.via.replace(/ \d.*$/, "");
    if (seen.has(venue)) continue; // the best pool of each venue that fills
    let amountOut = p.out;
    if (sellToUsdc) amountOut -= (amountOut * BigInt(feeBps)) / 10_000n;
    amountOut -= (amountOut * BigInt(taxOut)) / 10_000n;
    if (amountOut <= 0n) continue;
    const legs: Leg[] = [{ amountIn: 0n, hops: [p.hop] }];
    const build = (me: Address, minOut: bigint): Route => ({
      tokenIn, tokenOut, amountIn, minOut, to: me, deadline: BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_S), legs,
      flags: routeFlags(legs, { feeOnOut: sellToUsdc }) | (taxOut > 0 ? F_MEASURE_OUT : 0),
    });
    // a hook may refuse the router (or a pool may not fill): a USDC buy is eth_called before it is ever shown
    if (tokenIn === USDC && (await revertsForBuyer(amountIn, at, (me) => encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "swap", args: [build(me, 1n)] })))) continue;
    seen.add(venue);
    out.push({
      id: "v4", label: `UniRouter · ${p.via}`, detail: `${symbols.in} → ${symbols.out} on ${p.via}`, amountOut, feeBps, taxBps: taxOut,
      run: async (minOut) => {
        const me = await wallet();
        return approveAndSend(me, tokenIn, at, amountIn, { to: at, data: encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "swap", args: [build(me, minOut)] }) });
      },
    });
  }
  return out;
}

// ───────────────────────── fallbacks while UniRouter v2 is not registered ─────────────────────────

/** KyberSwap called directly (UniRouter v1 cannot call an aggregator), the platform fee charged inside the swap. */
async function kyberBuild(summary: unknown, me: Address, slippageBps: number): Promise<{ to: Address; data: Hex; value: bigint; amountOut: bigint }> {
  const b = await fetch(`${KYBER}/route/build`, {
    method: "POST", headers: { ...KYBER_HDR, "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ routeSummary: summary, sender: me, recipient: me, slippageTolerance: slippageBps, deadline: Math.floor(Date.now() / 1000) + SWAP_DEADLINE_S }),
  }).then((x) => x.json());
  const d = b?.data;
  if (!d?.data || !d?.routerAddress) throw new Error("KyberSwap could not build this route. Try again.");
  // the API's answer is not trusted with an approval: only the known KyberSwap router is ever approved or called
  if (getAddress(d.routerAddress) !== KYBER_ROUTER) throw new Error("KyberSwap answered with an unknown router, so nothing was sent.");
  return { to: KYBER_ROUTER, data: d.data as Hex, value: BigInt(d.transactionValue ?? 0), amountOut: BigInt(d.amountOut ?? 0) };
}

/** KyberSwap called directly (UniRouter v1 cannot call an aggregator), the platform fee charged inside the swap. Built
 *  and eth_called from the connected wallet BEFORE it is offered: Kyber happily routes through launchpad pools whose
 *  hooks refuse its executor ("sender != recipient"), and such a route must never be shown. */
async function kyberDirectRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<ArcRoute | null> {
  const fee = `&feeAmount=${ROUTE_FEE_BPS}&isInBps=true&chargeFeeBy=currency_in&feeReceiver=${FEE_WALLET}`;
  const k = await kyberQuote(tokenIn, tokenOut, amountIn, fee);
  if (!k) return null;
  const taxBps = await taxOf(tokenOut);
  const out = k.out - (k.out * BigInt(taxBps)) / 10_000n;
  if (out <= 0n) return null;
  const me = getAccount(wagmiConfig).address;
  if (me) {
    const tx = await kyberBuild(k.summary, me, 100 + taxBps);
    // only a wallet that can already pay is a fair test (no allowance / balance = the call reverts for that reason)
    const [allow, bal] = await Promise.all([r<bigint>(tokenIn, erc20Abi, "allowance", [me, tx.to]), r<bigint>(tokenIn, erc20Abi, "balanceOf", [me])]);
    // a USDC buy is tested even before the first approval (the allowance is overridden in the call)
    const fair = bal >= amountIn && (allow >= amountIn || tokenIn === USDC);
    if (fair && (await simulate(me, tx.to, tx.data, tx.value, tokenIn === USDC ? tx.to : undefined))) return null;
  }
  return {
    id: "kyber", label: "KyberSwap", detail: k.venues.length ? `via ${k.venues.join(", ")}` : "aggregated", amountOut: out, feeBps: ROUTE_FEE_BPS, taxBps,
    run: async (minOut, slippageBps) => {
      const me = await wallet();
      const tx = await kyberBuild(k.summary, me, slippageBps + taxBps);
      // the user's floor is on what lands (net of the transfer tax)
      if (tx.amountOut - (tx.amountOut * BigInt(taxBps)) / 10_000n < minOut) throw new Error("The price moved past your slippage. Refresh the quote.");
      return approveAndSend(me, tokenIn, tx.to, amountIn, { to: tx.to, data: tx.data, value: tx.value });
    },
  };
}

// ───────────────────────── the finder ─────────────────────────

/** Every Arc route that can fill this trade, best first (an empty list = truly no route anywhere). With UniRouter v2
 *  registered, EVERY route is one UniRouter.swap; until then the pad market and KyberSwap are called directly. */
export async function findArcRoutes(tokenIn: Address, tokenOut: Address, amountIn: bigint, decIn: number, symbols: { in: string; out: string },
  /** Called with the routes found SO FAR (best first) each time one more venue answers: the page shows the best
   *  number at once instead of waiting for the slowest venue (up to ~12 s). The final list is still the return value. */
  onPartial?: (routes: ArcRoute[]) => void): Promise<ArcRoute[] & { notes?: string[] }> {
  tokenIn = getAddress(tokenIn);
  tokenOut = getAddress(tokenOut);
  if (tokenIn === tokenOut || amountIn <= 0n) return [];
  // ANY UniPad launch (curve / pair / v3 / v4 pad, or an Arc launcher: AS, Dyn, v1, Uni-stock Pair) has a quote asset
  const isPad = (t: Address) => (t === USDC ? Promise.resolve(false) : launchQuoteOf("arc-mainnet", t).then((q) => !!q).catch(() => false));
  const [ri, padIn, padOut] = await Promise.all([routerInfo().catch(() => null), isPad(tokenIn), isPad(tokenOut)]);
  const general = ri && ri.version >= 2n;
  // a Uni stock trades on UniPad's instant desk / its own pools: KyberSwap lists none (each ask was a console 400)
  const stockSide = !!mirrorByAddress(tokenIn) || !!mirrorByAddress(tokenOut);
  const found: ArcRoute[] = [];
  const sorted = () => [...found].sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
  const notes: string[] = [];
  const report = <T,>(p: Promise<T>) => p.then((v) => {
    const got = !v ? [] : Array.isArray(v) ? (v as ArcRoute[]) : [v as unknown as ArcRoute];
    if (got.length) { found.push(...got); onPartial?.(sorted()); }
    return v;
  }, (e: unknown) => { if (e instanceof RouteNote) notes.push(e.message); throw e; });
  await Promise.allSettled([
    general ? withTimeout(routerRoutes(tokenIn, tokenOut, amountIn, symbols, padIn, padOut), ADAPTER_TIMEOUT_MS * 2) : Promise.resolve(null),
    withTimeout(unipoolRoute(tokenIn, tokenOut, amountIn, symbols)),
    // fallbacks only while the general router is not live
    withTimeout(unipadRoute(tokenIn, tokenOut, amountIn, decIn, symbols)),
    withTimeout(launcherRoute(tokenIn, tokenOut, amountIn, symbols), ADAPTER_TIMEOUT_MS * 2),
    withTimeout(stockRoute(tokenIn, tokenOut, amountIn, symbols), ADAPTER_TIMEOUT_MS * 2),
    // a UniPad pad token trades on its own UniPad market only, both ways: Kyber routes its buys through the pad's v4
    // pool, whose hook refuses Kyber's executor ("sender != recipient"), and its sells around the creator's tax
    general || padIn || padOut || stockSide ? Promise.resolve(null) : withTimeout(kyberDirectRoute(tokenIn, tokenOut, amountIn)),
    padIn || padOut ? Promise.resolve(null) : withTimeout(dexRoutes(tokenIn, tokenOut, amountIn, symbols), ADAPTER_TIMEOUT_MS * 2),
  ].map((p) => report(p as Promise<unknown>)));
  return Object.assign(sorted(), { notes });
}

export { applySlippage };
