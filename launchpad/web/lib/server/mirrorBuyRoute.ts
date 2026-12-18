// The on-demand buy route (owner's call 2026-10-30: "USDC on Arc -> USDC on Robinhood -> TSLA on Robinhood ->
// mint UniTSLA on Arc, one signature, instant"). Nobody fronts money but the bridge's own solver:
//   1. quote: the buyer's ONE Arc transaction, a Relay deposit of native USDC whose solver delivers USDG on Robinhood
//      Chain within seconds AND runs [USDG.approve(router), MirrorBuyRouter.buyAndLock(...)] there: the real stock is
//      bought on KyberSwap and locked in the UniPad vault for MirrorCourier on Arc. If the buy can't fill (price moved),
//      the destination call reverts and Relay refunds the buyer on Arc.
//   2. deliver: once Relay reports the fill, read the Robinhood transaction (the router's Routed + the vault's
//      Deposited), sign the courier and hub vouchers and submit MirrorCourier.deliver from UniPad's relayer: the hub
//      fast-mints the Uni token and the courier hands it to the buyer. Past the hub's fast cap the CCIP mint lands
//      at the courier ~40 min later and the same voucher delivers it.
import { createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, erc20Abi, fallback, getAddress, http, keccak256, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MIRROR_EVM_SOURCES, mirrorDeploymentFor } from "@/lib/mirrors";
import { FastError, fastInner, fastKey, relayerAccount, relayerKey, relaySend } from "@/lib/server/mirrorFast";
import { RH_RPC_HOSTS, mirrorOracleUsd } from "@/lib/server/mirrors";
import { cosignDeposit, once, quorumSig } from "@/lib/server/mirrorCosigner";
import { QUEUE_TTL_S, kyber, maxExecCost, queueAbi, queueDeliver, queueRoute, type RouteDelivery } from "@/lib/server/mirrorQueue";
import { randomBytes } from "node:crypto";
import { executePairIntent, loadPairIntent, pairBuyerFactory, predictPairIntent, savePairIntent, type PairIntent } from "./pairBuyerKeeper";

const ARC = 5042;
const RH = MIRROR_EVM_SOURCES.robinhood;
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
// excludeRFQSources: market makers' signed quotes fail when the buy router executes them (see mirrorSellRoute.ts)
const KYBER_API = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const RELAY = "https://api.relay.link";
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ARC_HOSTS = ["https://arc.drpc.org", "https://rpc.mainnet.arc.io"];
/** Below this the bridge + swap + CCIP fixed costs (~$1.2) are too large a share. */
/** Owner 2026-10-31: "we can take 4% for the platform owner". 3.6% here (USDG to the fee wallet on Robinhood, inside
 *  the buyer's one Relay call) + the hub's 0.4% instant fee (in Uni tokens, 20% of it to the referrer) = 4%. Buys only:
 *  a sale's payout floor is pinned at 99% by the cosigner and 97% by the guardian watchdog. */
export const PLATFORM_FEE_BPS = 0n; // owner 2026-11-01: no platform fee on Uni stocks (was 3.5%); network costs stay
const PLATFORM_FEE_TO = "0xa6274c9b22C127143B201294EDdc51C344444444" as Address; // mirrorsDeploy OWNER (fee recipient)
export const ROUTE_BUY_MIN_USDC = 5_000_000n; // owner 2026-10-31: $5 (measured all-in ~8% at $5, 4.5% at $10, 2.7% at $20: fixed ~$0.35)
/** The real stock must come within this of the on-chain price (fees and the CCIP leg excluded) or nothing is sent. */
const MAX_UNDER_BPS = 150;
const SWAP_SLIPPAGE_BPS = 50; // minStock = Kyber's quote less this (the route runs seconds later)
/** Relay's contracts on Arc the buyer's one transaction may go to (never anything Relay's API names alone). */
const RELAY_ARC = new Set(["0x0729e2a4716d9f7dd17858d5d504426d228697f7", "0x4cd00e387622c35bddb9b4c962c136462338bc31"]);
/** approve / transfer / transferFrom / permit / increaseAllowance: never in a deposit the buyer signs. */
const BAD_SELECTORS = new Set(["0x095ea7b3", "0xa9059cbb", "0x23b872dd", "0xd505accf", "0x39509351"]);

const routerAbi = parseAbi([
  "function buyAndLock(address stock, uint256 usdgIn, uint256 usdgForFee, bytes swapStock, bytes swapEth, uint256 minStock, address arcTo, address ref) returns (uint64)",
  "event Routed(uint64 indexed depositId, address indexed stock, address indexed arcTo, uint256 usdgIn, uint256 stockOut, address ref)",
]);
const vaultAbi = parseAbi([
  "function quoteDeposit(address token, uint256 amount, address to) view returns (uint256)",
  "function depositsPaused() view returns (bool)",
  "event Deposited(address indexed token, address indexed from, address indexed to, uint256 amount, uint64 depositId, bytes32 messageId)",
]);
const courierAbi = parseAbi([
  "function deliver(address token, uint256 amount, uint64 depositId, address to, address ref, bytes sig, uint64 deadline, bytes hubSig)",
  "function delivered(uint64) view returns (bool)",
]);
const hubAbi = parseAbi(["function landed(uint64) view returns (bool)", "function fastFeeBps() view returns (uint16)", "function fastFeeTo() view returns (address)"]);

export type { RouteDelivery };
/** The vault's deposit pause, cached 30 s. Paused (the Uni stock v2 migration's first step pauses v1) = every buy would
 *  revert on Robinhood after the buyer paid the bridge: refuse at the quote instead. A failed read never blocks a buy. */
let pauseHit: { vault: string; v: boolean; at: number } | null = null;
async function depositsPaused(vault: Address): Promise<boolean> {
  if (pauseHit && pauseHit.vault === vault && Date.now() - pauseHit.at < 30_000) return pauseHit.v;
  const v = await rh().readContract({ address: vault, abi: vaultAbi, functionName: "depositsPaused" }).catch(() => false);
  pauseHit = { vault, v, at: Date.now() };
  return v;
}
const feeCache = new Map<string, { fee: bigint; at: number }>();
// a refusing host is skipped at once (no per-host backoff): the next one answers in ~0.2 s
// receipts polled every 250 ms (viem's default is 4 s: it cost the delivery seconds)
const rh = () => createPublicClient({ pollingInterval: 250, transport: fallback(RH_RPC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
const arc = () => createPublicClient({ pollingInterval: 250, transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });

function route() {
  const dep = mirrorDeploymentFor(ARC);
  const res = dep?.reserves.robinhood;
  const hub = dep?.hubs.robinhood;
  if (!dep || !res?.vault || !hub || !dep.courier || !dep.buyRouter) throw new FastError("Instant buys aren't live yet.", 503);
  return { dep, vault: getAddress(res.vault), hub: getAddress(hub), courier: getAddress(dep.courier), router: getAddress(dep.buyRouter) };
}

/** The USDG->ETH leg for the Chainlink fee changes little: its route is reused for a minute per amount. */
const ethLegCache = new Map<string, { leg: { data: Hex; out: bigint }; at: number }>();
async function ethLeg(usdgIn: bigint, router: Address) {
  const k = `${router}:${usdgIn}`;
  const hit = ethLegCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.leg;
  const leg = await kyber(NATIVE, usdgIn, router);
  ethLegCache.set(k, { leg, at: Date.now() });
  return leg;
}

/** wei of ETH per 1 USDG: changes slowly, so cached 5 minutes and refreshed in the background once stale. */
let rateHit: { v: bigint; at: number; p?: Promise<bigint> } | null = null;
async function ethRate(router: Address): Promise<bigint> {
  const load = () => ethLeg(1_000_000n, router).then((l) => { rateHit = { v: l.out, at: Date.now() }; return l.out; });
  if (!rateHit) return load();
  if (Date.now() - rateHit.at > 300_000 && !rateHit.p) rateHit.p = load().catch(() => { if (rateHit) rateHit.p = undefined; return rateHit?.v ?? 0n; });
  return rateHit.v;
}

/** Relay's cut (6 dp USDC over the USDG delivered) last seen per size band (powers of two in dollars), 5 minutes:
 *  its fixed part makes small buys cost more than the flat 0.7% first guess. */
// Relay's router on Robinhood Chain (verified source, Sourcify): runs the buy's calls; cleanupErc20s sends a token's
// remaining balance (amount 0 = all). A future Relay router elsewhere just leaves the sweep a no-op (balance 0).
const RELAY_ROUTER_RH = "0x0729E2a4716d9f7dD17858d5d504426D228697f7" as Address;
const relayRouterAbi = parseAbi(["function cleanupErc20s(address[] tokens, address[] recipients, uint256[] amounts, bytes metadata)"]);
const relayCut = new Map<number, { cut: bigint; at: number }>();
const relayBand = (usdcIn: bigint) => Math.max(0, Math.floor(Math.log2(Number(usdcIn) / 1e6)));

/** The hub's instant fee (bps; 0 when switched off), cached 5 minutes: it only changes behind a 2-day timelock. */
let hubFeeHit: { v: bigint; at: number } | null = null;
async function hubFastFee(): Promise<bigint> {
  if (hubFeeHit && Date.now() - hubFeeHit.at < 300_000) return hubFeeHit.v;
  const a0 = arc();
  const [fb, ft] = await Promise.all([
    a0.readContract({ address: route().hub, abi: hubAbi, functionName: "fastFeeBps" }).catch(() => 40),
    a0.readContract({ address: route().hub, abi: hubAbi, functionName: "fastFeeTo" }).catch(() => "0x1"),
  ]);
  const v = /^0x0{40}$/i.test(String(ft)) ? 0n : BigInt(fb);
  hubFeeHit = { v, at: Date.now() };
  return v;
}

export interface RouteBuyQuote {
  tx: { chainId: number; to: Address; data: Hex; value: string }; // the ONE Arc transaction the buyer signs
  requestId: string;
  /** v6: the buy's handle in MirrorQueueRouter (send it back to route-deliver: found on chain before Relay reports). */
  tag?: Hex;
  usdcIn: string; // 6 dp, what the buyer pays (Relay's fee included)
  stockOut: string; // real stock bought (raw), at least this less SWAP_SLIPPAGE_BPS
  uniOut: string; // Uni tokens expected (all the stock bought is locked and delivered, less the hub's instant fee)
  uniMin: string; // ...and at least this (the swap's floor), or the buy refunds
  /** One-signature pair buy: where the stock is minted (the buyer's PairBuyIntent address). Absent = the buyer. */
  recipient?: string;
  underBps: number; // all-in vs the on-chain price
  /** What the buy costs, 6 dp USDC strings (so /swap can show the fixed part on small buys): Relay's bridge cut, UniPad's
   *  platform fee, the Chainlink CCIP fee, and allInUsdc = usdcIn less the Uni stock's value at the on-chain price
   *  (those three + the hub's instant fee + the swap's price impact). allInBps is that over usdcIn. */
  costs?: { relayUsdc: string; platformUsdc: string; chainlinkUsdc: string; hubFeeBps: number; allInUsdc: string; allInBps: number };
  seconds: number;
  ms?: { reads: number; legs: number; relay: number }; // where the quote's time went (for tuning)
}

/** The buyer's single Arc transaction for `usdcIn` (6 dp) of `token` (a Uni mirror on Arc). */
export async function routeBuyQuote(body: unknown): Promise<RouteBuyQuote> {
  const b = body as { user?: string; token?: string; usdcIn?: string; ref?: string; pairToken?: string; minOut?: string; deadline?: string };
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(b?.user)) || !/^0x[0-9a-fA-F]{40}$/.test(String(b?.token))) throw new FastError("Send user and token.");
  const user = getAddress(b.user!);
  const usdcIn = BigInt(String(b.usdcIn ?? "0").replace(/\D/g, "") || "0");
  if (usdcIn < ROUTE_BUY_MIN_USDC) throw new FastError(`Instant buys start at ${Number(ROUTE_BUY_MIN_USDC) / 1e6} USDC.`);
  const ref = /^0x[0-9a-fA-F]{40}$/.test(String(b.ref)) && getAddress(b.ref!) !== user ? getAddress(b.ref!) : "0x0000000000000000000000000000000000000000";
  const { dep, vault, router } = route();
  if (await depositsPaused(vault)) throw new FastError("Instant buys are paused while Uni stocks upgrade to v2. Back shortly.", 503);
  // One-signature buy of a Uni-stock-paired token: the stock is minted to the buyer's intent address (PairBuyIntentFactory
  // .predict), which buys the token for the buyer once the keeper runs it. minOut/deadline stay byte-exact decimal strings.
  let arcTo: Address = user;
  let intent: PairIntent | null = null;
  if (/^0x[0-9a-fA-F]{40}$/.test(String(b.pairToken)) && /^\d{1,78}$/.test(String(b.minOut)) && /^\d{1,12}$/.test(String(b.deadline))) {
    const factory = await pairBuyerFactory();
    if (factory) {
      const pairToken = getAddress(b.pairToken!);
      arcTo = await predictPairIntent(factory, user, pairToken, String(b.minOut), String(b.deadline));
      intent = { user, token: pairToken, minOut: String(b.minOut), deadline: String(b.deadline), recipient: arcTo };
    }
  }
  const stock = dep.stocks.find((s) => getAddress(s.token) === getAddress(b.token!) && s.source === "robinhood");
  if (!stock) throw new FastError("This Uni stock isn't on the instant route.");
  // independent reads in parallel (speed): the oracle price, the CCIP fee (cached 5 min) and the USDG->ETH rate
  const c = rh();
  const fk = `${vault}:${stock.underlying}`;
  const hit = feeCache.get(fk);
  const fresh = hit && Date.now() - hit.at < 300_000;
  // speed: everything that doesn't depend on another read runs at once, and the slow-moving parts (the CCIP fee,
  // the USDG->ETH rate, the hub's instant fee) come from short caches, so a warm quote is one Kyber + one Relay call
  const t0 = Date.now();
  // the price only checks the fill: it is read alongside the swap legs, never before them
  const pricing = mirrorOracleUsd(ARC, stock.token);
  // v6 (MirrorQueueRouter live): the bridge call only enqueues; no USDG->ETH leg, the buy instead signs the most it may
  // pay UniPad's executor for gas + CCIP (maxCost: a lone buy's worst case; batched buys pay their share, less)
  const v6 = queueRoute();
  const [feeWei, rate, fastFee, maxCost] = await Promise.all([
    v6 ? 0n : fresh ? Promise.resolve(hit!.fee) : c.readContract({ address: vault, abi: vaultAbi, functionName: "quoteDeposit", args: [getAddress(stock.underlying), 10n ** 18n, getAddress(dep.courier!)] }),
    v6 ? 1n : ethRate(router), // wei of ETH per 1 USDG
    hubFastFee(),
    v6 ? maxExecCost(getAddress(stock.underlying), usdcIn) : 0n,
  ]);
  if (!fresh && !v6) feeCache.set(fk, { fee: feeWei, at: Date.now() });
  // the CCIP deposit fee in ETH, bought with a sliver of the USDG: 10% headroom (the vault refunds the excess to the
  // router), rounded up to 0.01 USDG. 7% headroom (was 10% + rounding to 0.05: ~$0.03 a buy more than needed); a fee
  // that rose past it between quote and fill only fails the buy, which Relay refunds in full
  const usdgForFee = v6 ? maxCost : (((feeWei * 107n) / 100n * 1_000_000n) / (rate > 0n ? rate : 1n) / 10_000n + 1n) * 10_000n;
  const t1 = Date.now();

  // EXACT_INPUT (owner 2026-11-01: cheapest cross-chain): the buyer pays exactly `usdcIn`, Relay guarantees a minimum
  // of USDG on Robinhood, and the legs spend that minimum. Measured: EXACT_OUTPUT carried a flat 0.51% conversion
  // (1.02% all-in at $10, 0.62% at $100) where EXACT_INPUT costs 0.53% / 0.12%. Whatever arrives above the minimum
  // (<= the 0.1% slippage room) is swept to the fee wallet in the same call (RelayRouter.cleanupErc20s, amount 0 =
  // its whole balance). Relay's cut (usdcIn - minimum) is learned per size band so the first quote usually fits.
  const band = relayBand(usdcIn);
  const learned = relayCut.get(band);
  // Cold band: a starting guess (Relay's cut moves: 0.16 USDC at $5 one hour, 0.065 at $9 the next, measured 2026-11-02);
  // the first answer re-sizes it below either way, so a cold quote costs what a warm one does, one Relay call later.
  let usdgOut = learned && Date.now() - learned.at < 300_000 ? usdcIn - (learned.cut * 11n) / 10n : (usdcIn * 9_986n) / 10_000n - 150_000n;
  for (let pass = 0; ; pass++) {
    // UniPad's platform fee comes off the USDG on Robinhood, in the same Relay call: a plain transfer to the fee wallet
    const plat = (usdgOut * PLATFORM_FEE_BPS) / 10_000n;
    const usdgIn = usdgOut - plat;
    if (usdgIn <= 0n || usdgForFee >= usdgIn / 4n) throw new FastError("The amount is too small for the Chainlink fee.");
    // the ETH leg and the stock leg are independent: fetched together
    const [eth, buy, priceUsd] = await Promise.all([v6 ? null : ethLeg(usdgForFee, router), kyber(stock.underlying, usdgIn - usdgForFee, v6 ? v6.router : router), pricing]);
    const t2 = Date.now();
    if (!(priceUsd && priceUsd > 0)) throw new FastError("No fresh on-chain price right now: try again shortly.", 503);
    const minStock = (buy.out * BigInt(10_000 - SWAP_SLIPPAGE_BPS)) / 10_000n;
    const fairStock = (Number(usdgIn - usdgForFee) / 1e6 / priceUsd) * 1e18;
    const underBps = Math.round((1 - Number(buy.out) / fairStock) * 10_000);
    if (underBps > MAX_UNDER_BPS) throw new FastError(`The real ${stock.symbol} is ${(underBps / 100).toFixed(2)}% above the on-chain price on Robinhood right now: nothing was sent. Try again shortly.`, 409);

    const tag = v6 ? (`0x${randomBytes(32).toString("hex")}` as Hex) : undefined;
    const txs = v6 ? [
      ...(plat > 0n ? [{ to: RH.dollar, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [PLATFORM_FEE_TO, plat] }) }] : []),
      // usdcIn bounds what can arrive; enqueue takes all that did (no leftover, no sweep call)
      { to: RH.dollar, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [v6.router, usdcIn] }) },
      { to: v6.router, value: "0", data: encodeFunctionData({ abi: queueAbi, functionName: "enqueue", args: [getAddress(stock.underlying), usdcIn, minStock, maxCost, arcTo, user, ref, QUEUE_TTL_S, tag!] }) },
    ] : [
      ...(plat > 0n ? [{ to: RH.dollar, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [PLATFORM_FEE_TO, plat] }) }] : []),
      { to: RH.dollar, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, usdgIn] }) },
      { to: router, value: "0", data: encodeFunctionData({ abi: routerAbi, functionName: "buyAndLock", args: [getAddress(stock.underlying), usdgIn, usdgForFee, buy.data, eth!.data, minStock, arcTo, ref] }) },
      { to: RELAY_ROUTER_RH, value: "0", data: encodeFunctionData({ abi: relayRouterAbi, functionName: "cleanupErc20s", args: [[RH.dollar], [PLATFORM_FEE_TO], [0n], "0x"] }) },
    ];
    const q = await fetch(`${RELAY}/quote`, {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ user, originChainId: ARC, destinationChainId: RH.chainId, originCurrency: "0x0000000000000000000000000000000000000000", destinationCurrency: RH.dollar, amount: (usdcIn * 10n ** 12n).toString(), tradeType: "EXACT_INPUT", slippageTolerance: "5", refundTo: user, txs }),
    }).then((x) => x.json());
    const step = q?.steps?.find((s: { id: string }) => s.id === "deposit");
    const item = step?.items?.[0]?.data;
    if (!item?.to || q?.steps?.length !== 1 || step.items.length !== 1) throw new FastError(`The bridge has no route right now${q?.message ? ` (${q.message})` : ""}.`, 503);
    // what the buyer signs is checked here, never passed through: Arc, a Relay contract, a native-USDC deposit
    const data = String(item.data ?? "");
    if (Number(item.chainId ?? ARC) !== ARC || !RELAY_ARC.has(String(item.to).toLowerCase()) || !/^0x[0-9a-fA-F]*$/.test(data) || BAD_SELECTORS.has(data.slice(0, 10).toLowerCase())) {
      throw new FastError("The bridge returned an unexpected transaction: nothing was sent.", 502);
    }
    // native USDC on Arc has 18 decimals: the buyer's cost in 6 dp
    const paid = BigInt(item.value ?? "0") / 10n ** 12n;
    if (BigInt(item.value ?? "0") !== usdcIn * 10n ** 12n) throw new FastError("The bridge returned an unexpected amount: nothing was sent.", 502);
    const minOut = BigInt(String(q.details?.currencyOut?.minimumAmount ?? "0"));
    const cut = usdcIn - minOut;
    if (minOut > 0n && cut > 0n) relayCut.set(band, { cut, at: Date.now() });
    // The legs should spend Relay's guaranteed minimum less a tenth of its cut (the warm quote's room: a second quote can
    // land a hair lower). More than Relay guarantees can't fill; much less leaves the buyer's USDG to the fee-wallet sweep
    // (a cold guess overshot Relay's cut by 10 cents on a $9 buy). Either way: resize from this quote, up to twice.
    const target = minOut - cut / 10n - 1n;
    const over = usdgOut > minOut;
    const under = usdgOut < target - cut / 10n;
    if ((over || under) && pass < 2 && minOut > 0n && cut > 0n && cut < usdcIn / 5n) { usdgOut = target; continue; }
    if (over) throw new FastError("The bridge can't deliver enough for this buy right now: nothing was sent.", 409);
    if (intent) await savePairIntent([String(step.requestId), tag], intent);
    const uniOut = (buy.out * (10_000n - fastFee)) / 10_000n;
    const allIn = Math.max(0, Number(paid) / 1e6 - (Number(uniOut) / 1e18) * priceUsd);
    const costs = {
      relayUsdc: (cut > 0n ? cut : 0n).toString(), platformUsdc: plat.toString(), chainlinkUsdc: usdgForFee.toString(), hubFeeBps: Number(fastFee),
      allInUsdc: Math.round(allIn * 1e6).toString(), allInBps: paid > 0n ? Math.round((allIn * 1e6 / Number(paid)) * 10_000) : 0,
    };
    return {
      costs,
      ...(intent ? { recipient: intent.recipient } : {}),
      tx: { chainId: ARC, to: getAddress(item.to), data: item.data as Hex, value: String(item.value) },
      requestId: String(step.requestId),
      tag,
      usdcIn: paid.toString(),
      stockOut: buy.out.toString(),
      uniOut: uniOut.toString(),
      uniMin: ((minStock * (10_000n - fastFee)) / 10_000n).toString(),
      underBps,
      seconds: Number(q.details?.timeEstimate ?? 5) + 10,
      ms: { reads: t1 - t0, legs: t2 - t1, relay: Date.now() - t2 },
    };
  }
}


/** Deliver a route buy: `requestId` from routeBuyQuote, or `rhTx` (the Robinhood fill) + optional `depositId`
 *  (a fill can carry several route buys; without it, all of them are delivered and the first's status returned).
 *  Idempotent. */
/** routeDeliverCore, then (one-signature pair buy) the keeper runs the buyer's intent as soon as the stock is delivered. */
export async function routeDeliver(body: unknown): Promise<RouteDelivery> {
  const r = await routeDeliverCore(body);
  if (r.status === "delivered" && r.arcTo && r.uniToken) {
    const b = body as { requestId?: string; tag?: string };
    const intent = (await loadPairIntent(b?.requestId)) ?? (await loadPairIntent(b?.tag));
    // only the intent this delivery paid for (audit R4B-1): its address must be the delivery's arcTo
    // fire and forget: the buyer's page also polls the token balance, and calls execute itself if the keeper is down
    if (intent && getAddress(intent.recipient) === getAddress(r.arcTo)) {
      void executePairIntent(intent, r.uniToken).catch((e) => console.error("[pair-keeper]", e instanceof Error ? e.message.slice(0, 200) : e));
    }
  }
  return r;
}

async function routeDeliverCore(body: unknown): Promise<RouteDelivery> {
  const b = body as { requestId?: string; rhTx?: string; depositId?: string | number; tag?: string };
  // v6 (queue router) first; a buy it doesn't know (v5, in flight across the switch) goes on below
  if (queueRoute()) {
    const tag = /^0x[0-9a-fA-F]{64}$/.test(String(b?.tag)) ? (b.tag as Hex) : undefined;
    const rhTx = /^0x[0-9a-fA-F]{64}$/.test(String(b?.rhTx)) ? (b.rhTx as Hex) : undefined;
    const v6 = await queueDeliver({ tag, rhTx, requestId: b?.requestId });
    if (v6) return v6;
  }
  let rhTx = /^0x[0-9a-fA-F]{64}$/.test(String(b?.rhTx)) ? (b.rhTx as Hex) : null;
  if (!rhTx) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(b?.requestId))) throw new FastError("Send the requestId.");
    const s = await fetch(`${RELAY}/intents/status/v2?requestId=${b.requestId}`, { cache: "no-store" }).then((x) => x.json()).catch(() => null);
    if (s?.status === "refund" || s?.status === "failure") return { status: "refunded", note: "The stock couldn't be bought at your price: the bridge refunds your USDC on Arc." };
    if (s?.status !== "success" || !s?.txHashes?.length) return { status: "pending" };
    rhTx = s.txHashes[s.txHashes.length - 1] as Hex;
  }
  const { dep, vault, hub, courier, router } = route();
  const c = rh();
  const rc = await c.getTransactionReceipt({ hash: rhTx }).catch(() => null);
  if (!rc) return { status: "pending" };
  if (rc.status !== "success") return { status: "refunded", note: "The Robinhood Chain fill reverted: the bridge refunds your USDC on Arc." };
  if ((await c.getBlockNumber()) < rc.blockNumber + 1n) return { status: "pending" }; // one more block before signing
  const routed = parseEventLogs({ abi: routerAbi, logs: rc.logs.filter((l) => getAddress(l.address) === router), eventName: "Routed" });
  const deposits = parseEventLogs({ abi: vaultAbi, logs: rc.logs.filter((l) => getAddress(l.address) === vault), eventName: "Deposited" });
  const pairs = routed.flatMap((r) => {
    const d = deposits.find((l) => l.args.depositId === r.args.depositId && getAddress(l.args.to) === courier);
    return d ? [{ r, d }] : [];
  });
  if (!pairs.length) {
    if (b.requestId) return { status: "refunded", note: "The bridge filled but the stock buy didn't run: your USDC is with the bridge's refund (check your Arc or Robinhood Chain wallet)." };
    throw new FastError("That transaction isn't a UniPad instant buy.");
  }
  const want = b.depositId !== undefined && /^\d+$/.test(String(b.depositId)) ? BigInt(String(b.depositId)) : null;
  const todo = want === null ? pairs : pairs.filter((p) => p.r.args.depositId === want);
  if (!todo.length) throw new FastError("No such deposit in that transaction.");
  const out: RouteDelivery[] = [];
  for (const p of todo) {
    const id = p.d.args.depositId;
    out.push(await once(`deliver:${id}`, () => deliverOne(dep, hub, courier, p.d.args.token, p.d.args.amount, id, getAddress(p.r.args.arcTo), getAddress(p.r.args.ref), rhTx!)));
  }
  const first = dep.stocks.find((s) => s.source === "robinhood" && getAddress(s.underlying) === getAddress(todo[0].d.args.token));
  return { ...out[0], rhTx: rhTx!, arcTo: getAddress(todo[0].r.args.arcTo), ...(first ? { uniToken: getAddress(first.token) } : {}) };
}

async function deliverOne(dep: NonNullable<ReturnType<typeof mirrorDeploymentFor>>, hub: Address, courier: Address, underlying: Address, amount: bigint, id: bigint, to: Address, ref0: Address, rhTx: Hex): Promise<RouteDelivery> {
  const stock = dep.stocks.find((s) => s.source === "robinhood" && getAddress(s.underlying) === getAddress(underlying));
  if (!stock) throw new FastError("Not a listed stock.");
  const token = getAddress(stock.token);
  const ref = ref0;
  const a = arc();
  if (await a.readContract({ address: courier, abi: courierAbi, functionName: "delivered", args: [id] })) return { status: "delivered", depositId: id.toString() };

  const key = fastKey();
  const rk = relayerKey();
  if (!key || !rk) throw new FastError("Delivery is paused right now: your stock is locked and arrives by Chainlink in about 40 minutes.", 503);
  const signer = privateKeyToAccount(key);
  const inner = keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "address" }, { type: "address" }],
    ["UniPad courier v1", BigInt(ARC), courier, token, amount, id, to, ref],
  ));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 15 * 60);
  // the cosigner re-reads the Robinhood transaction itself and must name the same buyer, referrer and amount
  const co = (await cosignDeposit(rhTx, deadline, id)).find((v) => BigInt(v.depositId) === id);
  if (!co?.courierSig || getAddress(co.to) !== courier || getAddress(co.arcTo!) !== to || getAddress(co.ref!) !== ref || BigInt(co.amount) !== amount || getAddress(co.token) !== token) {
    throw new FastError("The cosigner's reading of the deposit differs: delivery held for review.", 409);
  }
  const sig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: inner } }) }, { signer: co.signer, sig: co.courierSig });
  const hubSig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: fastInner(ARC, hub, token, courier, amount, id, deadline) } }) }, { signer: co.signer, sig: co.hubSig });
  const relayer = relayerAccount(rk);
  const w = createWalletClient({ account: relayer, transport: fallback(ARC_HOSTS.map((h) => http(h))) });
  const landed = await a.readContract({ address: hub, abi: hubAbi, functionName: "landed", args: [id] });
  // fast first; past the fast cap (or once CCIP landed) the plain delivery
  for (const fast of landed ? [false] : [true, false]) {
    const args = [token, amount, id, to, ref, sig, deadline, fast ? hubSig : "0x"] as const;
    try {
      await a.simulateContract({ account: relayer, address: courier, abi: courierAbi, functionName: "deliver", args });
    } catch {
      continue;
    }
    const h = await relaySend(relayer, ARC, () => w.writeContract({ chain: null, address: courier, abi: courierAbi, functionName: "deliver", args }));
    const r = await a.waitForTransactionReceipt({ hash: h, timeout: 60_000 });
    if (r.status === "success") return { status: "delivered", arcTx: h, depositId: id.toString() };
    // a concurrent delivery may have won the race
    if (await a.readContract({ address: courier, abi: courierAbi, functionName: "delivered", args: [id] })) return { status: "delivered", depositId: id.toString() };
  }
  return { status: "ccip", depositId: id.toString(), note: `Your real ${stock.symbol} is locked; ${stock.mirrorSymbol} arrives by Chainlink in about 40 minutes (the instant limit is in use).` };
}
