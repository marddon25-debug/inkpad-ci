import "server-only";
// STARKPad stock route B, server side (design: launchpad/docs/STOCK_ROUTE_B_DESIGN.md §11; pure parts and the browser's
// checks: lib/starknet/stockRouteB.ts; every contract interface: lib/starknet/stockRouteBAbi.ts). DARK: nothing runs
// unless STARKNET_STOCK_ROUTE_B=1 AND lib/starknet/stockRouteB.json holds a deployed route; the API answers 404 otherwise.
//
// Buy : Starknet USDC -> Layerswap -> USDG in the order's CREATE2 buy box -> openAndBuy (Kyber, floor-checked on chain)
//       -> the stock over Hyperlane -> S-stock minted on Starknet (our self-relay, 3 of 4 Robinhood validators).
// Sell: S-stock burned on Starknet -> released into the sell box (our self-relay into Robinhood) -> openAndSell
//       -> USDG into the order's own Layerswap swap -> USDC to the user on Starknet.
// Every keeper step is read off the CHAIN (box state and events, balances, Layerswap's own record, Starknet receipts),
// never off what this keeper sent: a step someone else ran counts, a send that timed out is settled from its receipt
// later and only re-sent with the SAME nonce, and every box action is idempotent on chain (Done / Nothing reverts).
// Speed (design §9): a 250 ms Transfer-log poll on a dedicated Robinhood RPC wakes the order the moment its USDG (or its
// released stock) lands; Kyber routes are pre-built for the expected arrival and refreshed every 5 s while waiting;
// the relays poll every validator bucket in parallel every 400 ms (stockRouteBRelay.ts).
// Env: STARKNET_STOCK_ROUTE_B=1 (flag), STOCK_ROUTE_B_KEEPER_KEY (Robinhood keeper, ETH for gas + the Hyperlane fee),
// STOCK_ROUTE_B_RH_RPC (dedicated Robinhood RPC), the Starknet relayer env of lib/server/multichain/starknetRelay.ts.
// Layerswap (docs/STOCK_ROUTE_B_LAYERSWAP.md): every call is KEYLESS on purpose. Swap reads are scoped to the app that
// created the swap, so a swap made with a key would 404 for the browser's own keyless check. Limits are read per order.
// Known gap, stated with every quote and confirm (LS_REFUND_RISK): the swap record has no refund address, so nobody can
// check where a Layerswap refund would go.
import crypto from "node:crypto";
import { decodeErrorResult, getAbiItem, parseEventLogs, type Address, type Hex } from "viem";
import CONFIG_JSON from "../../starknet/stockRouteB.json";
import { kvLoad, kvMutate, kvSave } from "../kv";
import { once } from "../mirrorCosigner";
import { SN_USDC } from "../../starknet/stockRoute";
import { RESCUE_HOLD_NOTE, keeperAddress, onRelaySettled, relayRhToSn, relaySnToRh, rhClient, rhKeeperNonce, rhKeeperWrite, snTxStatus, type RelayView, type ReleaseExpect, type SellPlan } from "./stockRouteBRelay";
import { dropLease, takeLease, type LeaseOpts } from "./stockRouteBLease";
import { legOutOfBounds } from "./dollarLeg";
import { MF as MF_INSTANT, instantConfirm, instantQuote, instantRecord, instantServerOn, instantStep, type InstantOnOrder } from "./stockMintFirstHooks";
import { defaultPlan, ethLeg, ethLegOn, pickBuyFunding, readFundingLimits, type EthLeg, type FundingIo, type LsLimitsRaw } from "./stockRouteBFunding";
import { ETH_PATH_NOTE, ETH_REFUND_NOTE, SN_ETH, checkEthBuySwap, ethDepositCalls, fundingMaxUsd6, weiDec8, type FundingWire } from "../../starknet/stockRouteBFunding";
import { accessStage, laneReader, alwaysOpen, liveOrderGate, newOrdersProblem, notifySilence, priceGate, referenceReady, tradingHours, type SilenceAlarm, readBeat, readHold, readWatchBeat, routeBRole, startWebDeadMan, watchdogSilent, BEAT_STALE_MS, ORDERS_HELD_TEXT } from "./stockRouteBGuard";
import { POOL_SAMPLE_EVERY_MS, laneHoldNote, laneText, poolMedian, usMarketOpen, type LaneId, type LaneView, type PoolSample, type PriceVerdict } from "../../starknet/stockRouteBSafety";
import { snCall, snRpc, StarknetRpcError } from "./rpc";
import { hexFelt, u256 } from "../../starknet/encode";
import { STARKNET_WARP } from "../../multichain/starknet";
import {
  BOX_DONE, BOX_UNDONE, boxAbi, collateralAbi, depositoryAbi, erc20ReadAbi, erc20TransferEvent, guardIsmAbi, routeAbi, routeErrorsAbi,
} from "../../starknet/stockRouteBAbi";
import {
  ACTION_LAYERSWAP, ACTION_PAY_TO_EVM, KIND_BUY, KIND_SELL, LS_SUPPORT_URL, LANE_STANDARD, LS_EXPIRY_S, LS_RESCUE_MARGIN_S, LS_NETWORK, LS_REFUND_RISK, LS_SN_WATCHDOG, MIN_ORDER_USD6, ORDER_TTL_S, DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, USDG, FINAL_STATES,
  buyAmountIn, buyBoxOf, buyDepositCalls, buyFeeCall, buySplit, buyFloors, buyFromWire, buyHash, buyToWire, checkBuySwap, checkSellSwap, homeBoxOf,
  RESCUE_STATES, checkLsRescueSwap, encodeOrder, hypDeliveredToStarknet, lsHolding, lsHoldingNote, lsHoldingWire, kyberRouteProblem, lsLimitProblem, lsSequence, parseRouteBConfig, rescueBody, rescueCalls, rescueOpen, rescueSeqFor, rhToSnLane, snBytes, sellBoxOf, sellCallsB, sellCap, sellFloors, sellFromWire, sellHash, sellToWire, snUser32, timeline, valueAtBox,
  MAX_BUY_USD6, MAX_FEE_BPS, SN_SELECTOR, chargedFeeBps, feeUnderpaid, orderFeeUsdg, routeErrorWords, sellPays, isSaleBurn, snBurnOf, snDispatchMessage, snPaymentSeen, type SnBurnExpect, type SnEvent,
  type BuyOrder, type LaneStatus, type RouteBStock, type LsAction, type LsHolding, type LsSwapView, type RouteBConfig, type RouteBState, type SellOrder, type SnCall, type TimelineEntry, type Wire,
} from "../../starknet/stockRouteB";

/** `data`: extra JSON the route returns beside `error` (e.g. where a Layerswap leg's money is, for a rescue that can't run). */
const bad = (m: string, status = 400, data?: Record<string, unknown>) => Object.assign(new Error(m), { status, expose: true, ...(data ? { data } : {}) });
const LS = "https://api.layerswap.io/api/v2";
const KYBER_API = "https://aggregator-api.kyberswap.com/robinhood/api/v1";

/** Never send `openAndBuy` / `openAndSell` this close to the deadline (TooLate): the order goes the refund way instead. */
export const ACT_MARGIN_S = 10n;
/** Our send's receipt is awaited this long in a tick; after that the next tick settles it. */
const RECEIPT_WAIT_MS = 8_000;
/** A send not mined after this is replaced with the SAME nonce (never a second nonce for one action). */
export const PENDING_STALE_MS = 90_000;
/** A pre-built route is used while it is this fresh (the keeper refreshes waiting orders every ROUTE_REFRESH_MS). */
export const ROUTE_FRESH_MS = 15_000;
export const ROUTE_REFRESH_MS = 5_000;
/** Box log scan: blocks per read, reads per tick (Robinhood makes ~10 blocks a second). */
const LOG_STEP = 20_000n;
const LOG_MAX_READS = 10;
/** Leftover USDG / Layerswap refunds smaller than this aren't worth a Hyperlane message (~$0.12). */
const SWEEP_MIN = 500_000n;
/** Audit M6: the keeper pays the gas of a refund and is paid at most the keeper fee out of the box, so a box holding
 *  no more than the keeper fee plus SWEEP_MIN is never refunded by the keeper (a 1-unit donation cost it a refund).
 *  `refundBuy` stays permissionless on chain. */
export const refundWorthIt = (bal: bigint, keeperFee: bigint) => bal > keeperFee + SWEEP_MIN;
/** Audit 2026-12-11 M-2: RhBuyBox.refund and a USDG sweep (buy and sell boxes) revert Nothing() unless the box holds
 *  MORE than the order's keeper fee (capped at MAX_KEEPER_FEE), and pay the caller that fee. The keeper never sends one
 *  the contract would refuse (no gas burned on a revert), and sweeps only what leaves the user at least SWEEP_MIN after
 *  the sweep's own keeper fee. */
export const exitRuns = (bal: bigint, keeperFee: bigint) => bal > keeperFee;
export const sweepWorthIt = (bal: bigint, keeperFee: bigint) => exitRuns(bal, keeperFee) && bal >= keeperFee + SWEEP_MIN;
/** Audit 2026-12-11 M-2 (a): a return is unpaid (stock can't pay a fee), so the keeper pays for at most this many
 *  late exits (a release that can no longer be sold, a returnSell) per Starknet account per day. Over it the order
 *  waits for the next day's allowance; a rescue, or anyone's returnSell after EXIT_GRACE, stays open meanwhile. */
export const LATE_FREE_PER_DAY = 3, LATE_WINDOW_MS = 86_400_000;
/** The allowance's row: times of the late exits paid for in the window. Pure (tested); the store applies it with CAS. */
export function takeLateExit(times: readonly number[], now: number, perDay = LATE_FREE_PER_DAY): { next: number[]; ok: boolean } {
  const live = times.filter((t) => now - t < LATE_WINDOW_MS);
  return live.length >= perDay ? { next: live, ok: false } : { next: [...live, now], ok: true };
}
export const LATE_EXIT_NOTE = "This account has used today's free late returns. STARKPad sends this one back when the next is free (within 24 hours); you can also sign a rescue, and 24 hours after the deadline anyone can return it.";
/** Audit L6: the most ETH the keeper attaches to one box action for Hyperlane's delivery (measured ~7.7e-5 ETH; the
 *  box returns what it doesn't use). A quote above this is not paid: the action waits. */
export const HYP_VALUE_MAX = 500_000_000_000_000n;
/** Audit M2: one order is stepped at most once per TICK_MIN_MS, by at most TICKS_MAX steps at a time in this process;
 *  a route that failed its check or is under the floor is kept ROUTE_RETRY_MS before KyberSwap is asked again.
 *  Audit round 2 H-2: a pass over the limit WAITS for a slot (first come, first served) instead of being dropped, and
 *  the keeper loop asks in the order routeBSchedule gives (real orders first, oldest end first, one per account per
 *  round; unsigned orders after them; dust-funded ones last and at most once per LOW_TICK_MS). */
export const TICK_MIN_MS = 1_000, TICKS_MAX = 8, ROUTE_RETRY_MS = 3_000;
/** Audit round 2 H-2: how often the keeper loop steps an order of each kind. LS_TICK_MS: an order that only waits on
 *  Layerswap (its API, not the chain) or nobody signed yet; LOW_TICK_MS: a buy whose box holds no more than the keeper
 *  fee plus SWEEP_MIN (dust: nothing the keeper could do for it pays); AFTER_END_TICK_MS: an ended order still
 *  watched for value that arrives late (AFTER_END_WATCH_MS: an abandoned buy, a returned sale). */
export const LS_TICK_MS = 3_000, LOW_TICK_MS = 60_000, AFTER_END_TICK_MS = 10 * 60_000, AFTER_END_WATCH_MS = 48 * 3_600_000;
/** Audit M5: the per-order lease in the shared store (longer than the slowest pass; a dead holder loses it then). */
export const TICK_LEASE_MS = 60_000;
/** Audit H1: hints are candidates only. At most HINTS_MAX per order (newest first); one Starknet never shows is
 *  dropped after HINT_TTL_MS. The sale's burn is also looked for on chain every BURN_SCAN_MS without any hint. */
export const HINTS_MAX = 5, HINT_TTL_MS = 10 * 60_000, BURN_SCAN_MS = 5_000, BURN_SCAN_PAGES = 4;
/** An order nobody signed ends this long after its deadline (a sale: only once Starknet was scanned past it). */
export const UNSIGNED_GRACE_S = 600n;
/** Audit M1: caps. Unsigned orders (confirmed, nothing on chain yet): per caller and in total; an account's orders in
 *  progress (something on chain); every unfinished order. A full cap refuses the NEW order: nothing is ever evicted. */
// owner 2026-12-14 ("parallel rather than queue"): an account may have 20 orders on their way at once (was 5); signed
// orders are proven and never held by the unsigned caps
export const UNSIGNED_PER_CALLER = 10, UNSIGNED_MAX = 300, ACCOUNT_OPEN_MAX = 20, PENDING_MAX = 2_000;

// ───────────────────────────── flag + config ─────────────────────────────

/** The seconds a quote adds to Layerswap's own average (docs/STOCK_ROUTE_B_SPEED.md, measured p50 legs 2026-12-11):
 *  buy = signing 1.2 + arrival seen 0.4 + fill 2.2 + Robinhood validators (3rd of 4) 7 + relay 0.2 + Starknet delivery 1.8
 *  + page 0.75; sell = signing 1.2 + Starknet validators (2nd of 3) 10 + relay 0.35 + sale 0.6 + payout seen 0.9 + page 0.7. */
export const OUR_LEGS_S = { buy: 14, sell: 14 } as const;
export const stockRouteBEnabled = () => process.env.STARKNET_STOCK_ROUTE_B === "1";
export function stockRouteBConfig(json: unknown = CONFIG_JSON): RouteBConfig | null {
  const r = parseRouteBConfig(json);
  return "config" in r ? r.config : null;
}
const keeperKey = () => {
  if (routeBRole() !== "keeper") return null; // audit M5 + round 2 M-7: only the keeper role uses the key (unset = web)
  const k = (process.env.STOCK_ROUTE_B_KEEPER_KEY || "").trim();
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null;
};
/** Route B is usable: flag on, contracts deployed, keeper configured. */
export const stockRouteBLive = () => stockRouteBEnabled() && !!stockRouteBConfig() && !!keeperKey();
export function stockRouteBHealth() {
  const r = parseRouteBConfig(CONFIG_JSON);
  return { enabled: stockRouteBEnabled(), deployed: "config" in r, missing: "missing" in r ? r.missing : [], keeper: !!keeperKey() };
}
/** The largest buy the funding leg carries right now, for the page BEFORE the user types (kept 30 s; unread = {}).
 *  Quote and confirm read the limits again themselves: this number is only what the page shows. */
let buyMaxCache: { at: number; v: { buyMax?: number; buyVia?: { usdc: number | null; eth: number | null } } } | null = null;
export async function stockRouteBBuyMax(now = Date.now()) {
  if (buyMaxCache && now - buyMaxCache.at < 30_000) return buyMaxCache.v;
  const f = await readFundingLimits(fundingIo).catch(() => null);
  const on = ethLegOn();
  const v = f && (f.usdc || (on && f.eth)) ? { buyMax: Number(fundingMaxUsd6(f, on)) / 1e6, buyVia: { usdc: f.usdc ? Number(f.usdc.max6) / 1e6 : null, eth: on && f.eth ? Number(f.eth.max6) / 1e6 : null } } : {};
  buyMaxCache = { at: now, v };
  return v;
}
export const resetBuyMaxCache = () => { buyMaxCache = null; };
/** Stage 0's status as the page shows it: the access stage, each lane's validator freshness in plain words ("-" =
 *  unknown, "Held: ..." = the keeper sends nothing that way), whether new orders are held, and the keeper worker's
 *  heartbeat. In the web role `keeper` is the heartbeat, not the key. */
export interface RouteBSafetyView {
  stage?: string; lanes?: { rhsn: string; snrh: string }; lanesOk?: { rhsn: boolean | null; snrh: boolean | null };
  ordersHeld?: string | null; keeperBeatAt?: number | null; keeper?: boolean;
  /** The watchdog's last heartbeat (null = none or unread) and whether it is silent (older than 3 minutes). */
  watchdogBeatAt?: number | null; watchdogSilent?: boolean;
  /** When orders fill: "regular" (US session), "extended" or "always" (24/7, owner 2026-12-15). */
  hours?: string;
}
export async function stockRouteBSafety(now = Date.now()): Promise<RouteBSafetyView> {
  const c = stockRouteBEnabled() ? stockRouteBConfig() : null; // dark: nothing is read while the flag is off
  if (!c) return {};
  // the web process's own dead-man timer on the watchdog (the keeper worker runs its own check every pass)
  if (routeBRole() !== "keeper") startWebDeadMan();
  const [hold, beat, rhsn, snrh, wbeat] = await Promise.all([
    readHold().catch(() => ({ v: null, read: false })), readBeat().catch(() => ({ v: null, read: false })),
    laneReader(c).read("rhsn").catch(() => null), laneReader(c).read("snrh").catch(() => null),
    readWatchBeat().catch(() => ({ v: null, read: false })),
  ]);
  const beatOk = !!beat.v && now - beat.v.at <= BEAT_STALE_MS && !beat.v.killed;
  return {
    stage: accessStage(), hours: tradingHours(),
    lanes: { rhsn: laneText(rhsn), snrh: laneText(snrh) },
    lanesOk: { rhsn: rhsn ? rhsn.ok : null, snrh: snrh ? snrh.ok : null },
    ordersHeld: !hold.read ? "-" : hold.v ? ORDERS_HELD_TEXT : null,
    keeperBeatAt: beat.v?.at ?? null,
    watchdogBeatAt: wbeat.v?.at ?? null, watchdogSilent: !!watchdogSilent(wbeat, now),
    ...(routeBRole() !== "keeper" ? { keeper: beatOk } : {}),
  };
}
function need(): RouteBConfig {
  const c = stockRouteBConfig();
  if (!stockRouteBEnabled() || !c) throw bad("Not found.", 404);
  // web role (audit M5, M9): the key lives in the keeper worker; its heartbeat is checked per order (newOrdersProblem)
  if (!keeperKey() && routeBRole() === "keeper") throw bad("Stock trading on Starknet is paused right now.", 503);
  return c;
}
/** Stage 0 (Starknet audit H1, web audit M9): no new quote or order while the watchdog holds orders, the lane the
 *  order depends on isn't fresh, or (web role) the keeper worker's heartbeat is missing. Fail closed. */
async function openForOrders(c: RouteBConfig, side: "buy" | "sell") {
  const p = await newOrdersProblem(side, liveOrderGate(c));
  if (p) throw bad(p, 503);
}
// 24/7 (owner 2026-12-15, "just like tokenized assets"): out of hours the reference is the stock token's own on-chain
// price. The keeper samples one small quote a stock every POOL_SAMPLE_EVERY_MS into KV; the web process and the keeper
// both read the median from there. No samples (the keeper just started) = undefined = the last-print rule.
const poolPxKey = (ticker: string) => `snb:poolpx:${ticker.toUpperCase()}`;
/** One sample's size: $25 of USDG (6 dp): small enough to move nothing, large enough to be a real route. */
const POOL_SAMPLE_USDG = 25_000_000n;
async function offHoursPoolRef(ticker: string, now = Date.now()): Promise<number | null | undefined> {
  if (!alwaysOpen() || usMarketOpen(now)) return undefined;
  return poolMedian(await kvLoad<PoolSample[]>(poolPxKey(ticker), []).catch(() => []), now);
}
/** The keeper's sampler: one price-only quote a stock, one at a time. A failed quote adds nothing. */
export async function samplePoolPrices(c: RouteBConfig, quote: (token: Address) => Promise<bigint> = (token) => kyberRoute(USDG, token, POOL_SAMPLE_USDG, null).then((r) => r.out), gapMs?: number): Promise<number> {
  let n = 0;
  // spread over the whole period (one quote every ~18 s for 16 stocks): KyberSwap's keyless limit is per IP and shared
  // with real orders, and a burst of quotes is what it refuses (measured 2026-12-15: "Forbidden" after a few in a row)
  const list = Object.entries(c.stocks).filter(([, s]) => s.token.toLowerCase() !== USDG.toLowerCase() && !s.closed);
  const gap = gapMs ?? Math.max(400, Math.floor((POOL_SAMPLE_EVERY_MS - 20_000) / Math.max(1, list.length)));
  for (const [ticker, s] of list) {
    if (kyberPausedMs() > 0) { await nap(gap); continue; } // KyberSwap asked us to slow down: real orders go first
    const out = await quote(s.token).catch(() => 0n);
    if (out > 0n) {
      const px = Number((POOL_SAMPLE_USDG * 10n ** BigInt(s.decimals)) / out) / 1e6, now = Date.now();
      const prev = await kvLoad<PoolSample[]>(poolPxKey(ticker), []).catch(() => []);
      await kvSave(poolPxKey(ticker), [...prev, { at: now, px }].slice(-12), 7_200).then(() => { n++; }, () => {});
    }
    await nap(gap);
  }
  return n;
}
let poolSampledAt = 0, poolSampling = false;
/** Web audit M7 at quote and confirm: the pool's price against the market's (the keeper checks again before it fills). */
async function priceOk(s: { ticker: string; token: Address; decimals: number }, usdg: bigint, tokens: bigint) {
  if (s.token.toLowerCase() === USDG.toLowerCase()) return;
  const v = await priceGate({ ticker: s.ticker, token: s.token, decimals: s.decimals, usdg, tokens, poolRef: await offHoursPoolRef(s.ticker) });
  if (!v.ok) throw bad(v.note ?? "The price can't be checked right now.", 409);
}
const stockOf = (c: RouteBConfig, ticker: unknown) => {
  const s = c.stocks[String(ticker ?? "").toUpperCase()];
  if (!s) throw bad("That stock isn't on Starknet yet.", 404);
  if (s.closed) throw bad("That stock is closed for new orders on STARKPad.", 409); // audit L10: open orders still finish
  return { ticker: String(ticker).toUpperCase(), ...s };
};
const slip = (v: unknown) => {
  // a whole number of bps only (audit I6: "1e2", [50] and "0x32" used to pass through Number())
  const n = v === undefined || v === null || v === "" ? DEFAULT_SLIPPAGE_BPS : typeof v === "number" ? v : typeof v === "string" && /^\d{1,4}$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 10 || n > MAX_SLIPPAGE_BPS) throw bad("Slippage must be between 0.1% and 3%.");
  return n;
};
const uint = (v: unknown, what: string) => {
  const s = String(v ?? "");
  if (!/^\d{1,40}$/.test(s) || BigInt(s) === 0n) throw bad(`Send ${what}.`);
  return BigInt(s);
};
/** A request's Starknet account, or a 400 (audit L7: a bad one used to surface as a 500). */
const sn32 = (v: unknown) => {
  try { return snUser32(String(v ?? "")); } catch { throw bad("That isn't a Starknet address."); }
};
/** Layerswap's swap ids as they go into a URL path (audit I5). */
const LS_SWAP_ID = /^[0-9a-zA-Z-]{8,80}$/;
const dec6 = (v: bigint) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, "0")}`;

// ───────────────────────────── Layerswap + Kyber (keyless) ─────────────────────────────

/** Keyless on purpose (header): the browser must be able to read back every swap this creates. */
async function lsFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${LS}${path}`, { ...init, cache: "no-store", signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/json" } }).catch(() => null);
  if (!r) throw bad("Couldn't reach Layerswap: try again.", 503);
  const j = (await r.json().catch(() => null)) as { data?: T; error?: { code?: string; message?: string; metadata?: { AmountLimit?: number } } } | null;
  const e = j?.error;
  if (e?.code === "LESS_THAN_MIN_ERROR") throw bad(`Too small for Layerswap: the minimum is ${e.metadata?.AmountLimit ?? "-"}.`);
  if (e?.code === "GREATER_THAN_MAX_ERROR" || e?.code === "MORE_THAN_MAX_ERROR") throw bad(`Too large for one order: the maximum is ${e.metadata?.AmountLimit ?? "-"}.`);
  if (!r.ok || !j || e || j.data === undefined) throw bad("Layerswap can't take this order right now: try again shortly.", 503);
  return j.data;
}
interface LsQuote { receive_amount: number; min_receive_amount: number; total_fee_in_usd?: number; avg_completion_time?: string }
const to6 = (n: number) => BigInt(Math.floor(Math.round(n * 1e7) / 10)); // Layerswap's decimals -> 6 dp, rounded DOWN
async function lsQuote(dir: "in" | "out", amount6: bigint): Promise<{ receive: bigint; minReceive: bigint; feeUsd: number; seconds: number }> {
  const q = new URLSearchParams(dir === "in"
    ? { source_network: LS_NETWORK.starknet, source_token: "USDC", destination_network: LS_NETWORK.robinhood, destination_token: "USDG", amount: dec6(amount6), refuel: "false" }
    : { source_network: LS_NETWORK.robinhood, source_token: "USDG", destination_network: LS_NETWORK.starknet, destination_token: "USDC", amount: dec6(amount6), refuel: "false", use_depository: "true" });
  const d = await lsFetch<{ quote: LsQuote }>(`/quote?${q}`);
  const t = /^(\d+):(\d+):(\d+)/.exec(d.quote.avg_completion_time ?? "");
  return { receive: to6(d.quote.receive_amount), minReceive: to6(d.quote.min_receive_amount), feeUsd: Number(d.quote.total_fee_in_usd ?? 0), seconds: t ? +t[1] * 3600 + +t[2] * 60 + +t[3] : 15 };
}
interface LsCreated { swap: LsSwapView; deposit_actions?: LsAction[]; quote?: LsQuote }
/** GET /limits for this route, in 6 dp (USDC / USDG). */
async function lsLimits(dir: "in" | "out"): Promise<{ min6: bigint; max6: bigint }> {
  const q = new URLSearchParams(dir === "in"
    ? { source_network: LS_NETWORK.starknet, source_token: "USDC", destination_network: LS_NETWORK.robinhood, destination_token: "USDG", refuel: "false" }
    : { source_network: LS_NETWORK.robinhood, source_token: "USDG", destination_network: LS_NETWORK.starknet, destination_token: "USDC", refuel: "false", use_depository: "true" });
  const d = await lsFetch<{ min_amount?: number; max_amount?: number }>(`/limits?${q}`);
  if (!(Number(d.min_amount) >= 0) || !(Number(d.max_amount) > 0)) throw bad("Couldn't read Layerswap's limits: try again shortly.", 503);
  return { min6: BigInt(Math.ceil(Number(d.min_amount) * 1e6)), max6: to6(Number(d.max_amount)) };
}
async function withinLimits(dir: "in" | "out", amount6: bigint) {
  const lim = await lsLimits(dir);
  const p = lsLimitProblem(amount6, lim, dir === "in" ? "buy" : "sell");
  if (p) throw bad(p);
  return { min: lim.min6.toString(), max: lim.max6.toString() };
}
/** The ETH funding path (lib/server/starknet/stockRouteBFunding.ts): Layerswap Starknet ETH -> RH USDG, same box. */
async function lsQuoteEth(wei: bigint): Promise<{ receive: bigint; minReceive: bigint; feeUsd: number; seconds: number }> {
  const q = new URLSearchParams({ source_network: LS_NETWORK.starknet, source_token: "ETH", destination_network: LS_NETWORK.robinhood, destination_token: "USDG", amount: weiDec8(wei), refuel: "false" });
  const d = await lsFetch<{ quote: LsQuote }>(`/quote?${q}`);
  const t = /^(\d+):(\d+):(\d+)/.exec(d.quote.avg_completion_time ?? "");
  return { receive: to6(d.quote.receive_amount), minReceive: to6(d.quote.min_receive_amount), feeUsd: Number(d.quote.total_fee_in_usd ?? 0), seconds: t ? +t[1] * 3600 + +t[2] * 60 + +t[3] : 15 };
}
const lsLimitsRaw = (src: "USDC" | "ETH") => lsFetch<LsLimitsRaw>(`/limits?${new URLSearchParams({ source_network: LS_NETWORK.starknet, source_token: src, destination_network: LS_NETWORK.robinhood, destination_token: "USDG", refuel: "false" })}`);
/** The funding leg's transports (tests swap them: setFundingIo). */
let fundingIo: FundingIo = { limits: lsLimitsRaw, quoteEth: lsQuoteEth, plan: defaultPlan };
export const setFundingIo = (io: Partial<FundingIo> | null) => { fundingIo = io ? { ...fundingIo, ...io } : { limits: lsLimitsRaw, quoteEth: lsQuoteEth, plan: defaultPlan }; };
const QUOTE_TAKER_SN = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d"; // swap.ts QUOTE_TAKER (quote-only stand-in)
/** The route's live gates: lane 0's fill switch (off = keeper fills revert LaneOff) and the per-deposit Layerswap cap
 *  (a sale whose Layerswap amount is above it reverts TooBig). */
async function routeGates(c: RouteBConfig): Promise<{ laneOn: boolean; maxLsDeposit: bigint }> {
  const [laneOn, maxLsDeposit] = await Promise.all([
    rh().readContract({ address: c.route, abi: routeAbi, functionName: "laneOn", args: [LANE_STANDARD] }),
    rh().readContract({ address: c.route, abi: routeAbi, functionName: "maxLsDeposit" }),
  ]).catch(() => { throw bad("Couldn't read the stock route: try again shortly.", 503); });
  if (!laneOn) throw bad("STARKPad stock orders are paused right now: try again later.", 503);
  return { laneOn, maxLsDeposit };
}
/** RhStockRoute.feeBps(): the platform fee now (bps), read from the chain and kept FEE_CACHE_MS. It is what every new
 *  order signs as "the most this order pays" and what the keeper refuses to fill under. */
export const FEE_CACHE_MS = 5_000;
let feeCache: { at: number; route: string; bps: number } | null = null;
export const resetRouteFeeCache = () => { feeCache = null; };
export async function readRouteFeeBps(c: Pick<RouteBConfig, "route">, read: () => Promise<number | bigint> = () => rh().readContract({ address: c.route, abi: routeAbi, functionName: "feeBps" }), now = Date.now()): Promise<number> {
  if (feeCache && feeCache.route === c.route && now >= feeCache.at && now - feeCache.at < FEE_CACHE_MS) return feeCache.bps;
  const bps = Number(await read());
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) throw new Error("the route's fee is out of range");
  feeCache = { at: now, route: c.route, bps };
  // audit round 2 M-9: when the fee first read this value (shared row): orders made before it are filled at their own
  if (feeSeen?.bps !== bps) {
    feeSeen = { bps, since: now };
    void kvMutate<{ bps: number; since: number } | null, void>(FEE_SEEN_KEY, () => null, (cur) => (cur?.bps === bps ? { result: undefined } : { next: { bps, since: now }, result: undefined })).catch(() => {});
  }
  return bps;
}
const FEE_SEEN_KEY = "snb:fee:seen";
let feeSeen: { bps: number; since: number } | null = null;
/** Audit round 2 M-9: the time the route's current fee was first read by any STARKPad process (null = unknown). */
export const routeFeeSince = async (bps: number): Promise<number | null> => {
  const r = await kvLoad<{ bps: number; since: number } | null>(FEE_SEEN_KEY, null).catch(() => null);
  return r && r.bps === bps ? r.since : feeSeen?.bps === bps ? feeSeen.since : null;
};
/** Audit round 2 M-9: an order that signed less than the current fee is refused only when it was made after the raise
 *  was first seen (plus the FEE_CACHE_MS a quote may still show the old fee): one made before is filled at its own
 *  signed fee, as the contract charges min(signed, current). Unknown raise time = refused (the old rule). Pure. */
export const feeRefused = (signed: number, cur: number, created: number, since: number | null) => feeUnderpaid(signed, cur) && (since === null || created > since + FEE_CACHE_MS);
/** The fee for a new quote or order: the chain's, or a 503 (an order is never made with a guessed fee). */
const orderFeeBps = (c: RouteBConfig) => readRouteFeeBps(c).catch(() => { throw bad("Couldn't read the stock route: try again shortly.", 503); });
/** A revert of the route or a box in plain words (routeErrorWords), or null when the error carries none we know. */
export function routeRevertWords(e: unknown): string | null {
  // viem: ContractFunctionRevertedError keeps an error its ABI doesn't know as `raw`; an RPC error carries `data`
  const hex = (v: unknown): string | null => (typeof v === "string" && /^0x[0-9a-fA-F]{8,}$/.test(v) ? v : null);
  let data: string | null = null;
  for (let x = e as { raw?: unknown; data?: unknown; cause?: unknown } | null | undefined, i = 0; x && typeof x === "object" && i < 10 && !data; x = x.cause as typeof x, i++) {
    data = hex(x.raw) ?? hex(x.data) ?? hex((x.data as { data?: unknown } | undefined)?.data);
  }
  if (!data) return null;
  try {
    const r = decodeErrorResult({ abi: routeErrorsAbi, data: data as Hex });
    return routeErrorWords(r.errorName, (r.args ?? []) as readonly unknown[]);
  } catch { return null; }
}
function overLsCap(lsAmount: bigint, cap: bigint): string | null {
  if (lsAmount <= cap) return null;
  const usd = (Number(cap) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return "Too large for one sale: the route takes at most $" + usd + " per sale.";
}
/** The Depository's on-chain receiver whitelist (a sell's lsReceiver must be on it) and its pause switch. */
async function depositoryState(c: RouteBConfig): Promise<{ receivers: readonly Address[]; paused: boolean }> {
  const [receivers, paused] = await Promise.all([
    rh().readContract({ address: c.lsDepository, abi: depositoryAbi, functionName: "getWhitelistedAddresses" }),
    rh().readContract({ address: c.lsDepository, abi: depositoryAbi, functionName: "paused" }),
  ]).catch(() => { throw bad("Couldn't read Layerswap's Depository: try again shortly.", 503); });
  return { receivers, paused };
}
/** STARKPad's own KyberSwap client id (audit L5; the browser sends the same one). */
export const KYBER_CLIENT_ID = "starkpad";
/** Audit M2: KyberSwap answers 429 to bursts. One 429 pauses EVERY KyberSwap call of this process, 2 s at first and
 *  doubling to 60 s while 429s keep coming; an answered call resets it. */
// owner 2026-12-14 ("way faster"): measured live, the keeper sent openAndSell 83 s and a buy 32 to 125 s after the
// order was ready while the chain confirmed in 1 s; a 429 pause that doubles to 60 s is that wait. Capped at 8 s.
export const KYBER_BACKOFF_MIN_MS = 2_000, KYBER_BACKOFF_MAX_MS = 8_000;
const kyberPause = { until: 0, ms: 0 };
/** Records one KyberSwap answer; returns how long calls stay paused from `now` (0 = not paused). */
export function kyberAnswered(status: number, now = Date.now()): number {
  if (status === 429) {
    kyberPause.ms = kyberPause.ms ? Math.min(KYBER_BACKOFF_MAX_MS, kyberPause.ms * 2) : KYBER_BACKOFF_MIN_MS;
    kyberPause.until = now + kyberPause.ms;
  } else if (status >= 200 && status < 300) { kyberPause.ms = 0; kyberPause.until = 0; }
  return Math.max(0, kyberPause.until - now);
}
export const kyberPausedMs = (now = Date.now()) => Math.max(0, kyberPause.until - now);
// owner rule: stock pages never name the route; the provider stays in comments and server logs only
const KYBER_SLOW = "Prices are busy right now: try again in a few seconds.";
/** 2026-12-14 live: KyberSwap's keyless limit is per IP and shared with every other KyberSwap user on this host, and a
 *  single 429 surfaced to the trader as an error. A pause of up to KYBER_WAIT_MAX_MS is now waited out, and a 429 is
 *  retried once after its backoff, before the trader hears about it. */
export const KYBER_WAIT_MAX_MS = 4_000;
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function kyberJson(url: string, init: RequestInit, retried = false): Promise<any> {
  const paused = kyberPausedMs();
  if (paused > 0 && !retried) { const other = await kyberPlain(url, init); if (other) return other; } // paused: the plain way first, no wait
  if (paused > KYBER_WAIT_MAX_MS) throw bad(KYBER_SLOW, 503);
  if (paused > 0) await nap(paused);
  const r = await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(6_000) }).catch(() => null);
  if (!r) return null;
  const wait = kyberAnswered(r.status);
  if (r.status === 429) {
    // 2026-12-14 measured: the limit is kept per label, and the labelled and the plain call have separate ones (one
    // answered 429 while the other answered 200 from the same host). The other way in is tried at once, before any wait.
    if (!retried) { const other = await kyberPlain(url, init); if (other) return other; }
    if (!retried && wait <= KYBER_WAIT_MAX_MS) { await nap(wait); return kyberJson(url, init, true); }
    throw bad(KYBER_SLOW, 503);
  }
  return r.json().catch(() => null);
}
/** The same call without the "x-client-id" label; an answer ends the pause. null = no answer that way either. */
const plainPause = { until: 0, ms: 0 };
async function kyberPlain(url: string, init: RequestInit): Promise<any> {
  if (Date.now() < plainPause.until) return null; // its own 429 pause (same doubling, same cap): never asked in a loop
  const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).filter(([k]) => k.toLowerCase() !== "x-client-id"));
  const r = await fetch(url, { ...init, headers, cache: "no-store", signal: AbortSignal.timeout(6_000) }).catch(() => null);
  if (r?.status === 429) { plainPause.ms = plainPause.ms ? Math.min(KYBER_BACKOFF_MAX_MS, plainPause.ms * 2) : KYBER_BACKOFF_MIN_MS; plainPause.until = Date.now() + plainPause.ms; }
  if (!r?.ok) return null;
  plainPause.ms = 0; plainPause.until = 0;
  const j = await r.json().catch(() => null);
  if (j) kyberAnswered(200);
  return j;
}
/** Price-only routes (no box: quotes, confirm's floors) are shared for KYBER_ROUTE_TTL_MS: one KyberSwap call per pair
 *  and amount however many pages ask (a page re-quotes every 15 s). A built trade (box set) is never cached. */
export const KYBER_ROUTE_TTL_MS = 8_000;
const kyberRoutes = new Map<string, { at: number; p: Promise<{ data: Hex; out: bigint }> }>();
function kyberRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint, box: Address | null): Promise<{ data: Hex; out: bigint }> {
  if (box) return kyberRouteLive(tokenIn, tokenOut, amountIn, box);
  const key = `${tokenIn}:${tokenOut}:${amountIn}`.toLowerCase(), now = Date.now();
  const hit = kyberRoutes.get(key);
  if (hit && now - hit.at < KYBER_ROUTE_TTL_MS) return hit.p;
  const p = kyberRouteLive(tokenIn, tokenOut, amountIn, null);
  kyberRoutes.set(key, { at: now, p });
  p.catch(() => { if (kyberRoutes.get(key)?.p === p) kyberRoutes.delete(key); }); // a failure is never shared
  if (kyberRoutes.size > 500) for (const [k, v] of kyberRoutes) if (now - v.at >= KYBER_ROUTE_TTL_MS) kyberRoutes.delete(k);
  return p;
}
/** 2026-12-15 measured live: at the page's own pace (one preview every 15 s) 3 of 12 previews answered "KyberSwap asked
 *  STARKPad to slow down" (the keyless limit is per IP). A PREVIEW may reuse this pair's last answered price for
 *  KYBER_PREVIEW_STALE_MS, scaled to an amount within 5% of the one priced. Confirm never comes here: it prices live. */
export const KYBER_PREVIEW_STALE_MS = 45_000;
/** 2026-12-19 live (stocks public): open pages' previews shared the per-IP price limit with the keeper's trade build, and
 *  buy 0x59a3342cbb waited 27 s in "funded" on "Prices are busy". A preview now reuses this pair's answer for a nearby
 *  amount for KYBER_PREVIEW_FRESH_MS before asking again. Previews only: confirm and the keeper always price live. */
export const KYBER_PREVIEW_FRESH_MS = 10_000;
export function previewFromLast(last: { at: number; amountIn: bigint; out: bigint } | undefined, amountIn: bigint, now = Date.now(), maxAgeMs = KYBER_PREVIEW_STALE_MS): bigint | null {
  if (!last || last.amountIn <= 0n || amountIn <= 0n || now - last.at > maxAgeMs || now < last.at) return null;
  const d = amountIn > last.amountIn ? amountIn - last.amountIn : last.amountIn - amountIn;
  if (d * 20n > last.amountIn) return null;
  return (last.out * amountIn) / last.amountIn;
}
const kyberLast = new Map<string, { at: number; amountIn: bigint; out: bigint }>();
async function kyberPreview(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<{ data: Hex; out: bigint }> {
  const pair = `${tokenIn}:${tokenOut}`.toLowerCase();
  const fresh = previewFromLast(kyberLast.get(pair), amountIn, Date.now(), KYBER_PREVIEW_FRESH_MS);
  if (fresh !== null && fresh > 0n) return { data: "0x", out: fresh };
  try {
    const k = await kyberRoute(tokenIn, tokenOut, amountIn, null);
    if (k.out > 0n) kyberLast.set(pair, { at: Date.now(), amountIn, out: k.out });
    return k;
  } catch (e) {
    const out = (e as Error)?.message === KYBER_SLOW ? previewFromLast(kyberLast.get(pair), amountIn) : null;
    if (out === null || out <= 0n) throw e;
    return { data: "0x", out };
  }
}
async function kyberRouteLive(tokenIn: Address, tokenOut: Address, amountIn: bigint, box: Address | null): Promise<{ data: Hex; out: bigint }> {
  // RFQ makers revert inside contracts: always excluded (2026-10-31)
  const r = await kyberJson(`${KYBER_API}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&excludeRFQSources=true`, { headers: { "x-client-id": KYBER_CLIENT_ID } });
  const sum = r?.data?.routeSummary;
  if (!sum?.amountOut) throw bad("No price for this stock right now: try again shortly.", 503);
  if (!box) return { data: "0x", out: BigInt(sum.amountOut) };
  const b = await kyberJson(`${KYBER_API}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": KYBER_CLIENT_ID }, body: JSON.stringify({ routeSummary: sum, sender: box, recipient: box, slippageTolerance: 50 }) });
  if (!b?.data?.data) throw bad("The trade couldn't be built just now: retrying.", 503);
  return { data: b.data.data as Hex, out: BigInt(b.data.amountOut ?? sum.amountOut) };
}

// ───────────────────────────── orders (KV) ─────────────────────────────

export type RouteBFn = "openAndBuy" | "openAndSell" | "refundBuy" | "returnSell" | "sweepBuy" | "sweepSell" | "flushHome" | "executeRescue" | "noteHome";
export interface RouteBOrder {
  hash: Hex; side: "buy" | "sell"; ticker: string; snUser: Hex; created: number;
  /** A buy's STARKPad fee taken on Starknet (USDC 6 dp, the fee wallet transfer signed with the deposit). */
  extraFee6?: string;
  buy?: Wire<BuyOrder>; sell?: Wire<SellOrder>; box: Address; homeBox: Address;
  /** seq: the swap's sequence number (the Depository id / the Starknet watch argument). */
  ls: { id: string; amount6: string; receive6?: string; minReceive6?: string; seq?: string;
    /** The ETH funding path (stockRouteBFunding.ts): the source is Starknet ETH, `wei` deposited, after `swapCalls`
     *  (Starknet USDC -> ETH on Ekubo, same transaction). amount6 stays the USDC the user spends. Absent = USDC direct. */
    src?: "ETH"; wei?: string; swapCalls?: SnCall[] };
  quote: { expect: string; min: string; seconds: number; costs: Record<string, string | number> };
  state: RouteBState; history: TimelineEntry[]; receipts: Partial<Record<RouteBState, string>>;
  /** The user's Starknet transaction, set ONLY once the keeper read it on Starknet and it is this order's (a sale: the
   *  burn into this order's box, also kept as burnTx; a buy: the USDC payment). A hint never lands here unchecked. */
  snTx?: string;
  /** A sale's burn, verified on Starknet (its receipt holds this order's own dispatch): what the relay delivers. */
  burnTx?: string;
  /** Unverified Starknet transactions the page named for this order (audit H1: candidates, never a decision). */
  hints?: SnHint[];
  /** The Starknet block at confirm; the cursor, last run and last complete run of the hint-free burn scan. */
  snFromBlock?: number; burnScanned?: number; burnScanAt?: number; burnScanDone?: number;
  /** The last keeper pass (audit M2: at most one per TICK_MIN_MS). */
  tickedAt?: number;
  /** Audit M1: who asked for it (a caller bucket, for the unsigned-orders cap) and whether anything reached the chain. */
  by?: string; engaged?: boolean;
  /** Audit round 2 H-2: the USDG the keeper last saw on a buy box (raw, 6 dp), for the scheduler's dust class. */
  boxBal?: string;
  /** Audit round 2 M-6: this sale's live announcement was counted against its account's daily meter. */
  announceOk?: boolean;
  /** Audit round 3 R3-2: this sale's live announcement was counted against its router's hourly meter. */
  announceRouterOk?: boolean;
  /** Audit round 2 M-8: hashes of our sends that were replaced or whose nonce the chain reported spent. One of them may
   *  still be the one that was mined: settle() keeps reading their receipts (and a sweep or flush's box event). */
  dropped?: { key: string; hash: Hex; fn: RouteBFn; at: number }[];
  /** Audit round 2 L-11: the stock's route as listed when the order was made, so a later delisting still lets the
   *  keeper relay the burn and return the stock (never trade it). */
  stockRef?: RouteBStock;
  /** M-8: the cursor of the Swept / Flushed scan for a dropped sweep or flush. */
  lostScan?: string;
  /** Audit 2026-12-11 M-2 (a): this order's late exit was counted against its account's daily allowance (once). */
  lateFree?: boolean;
  /** Web audit M8: when the order's maker confirmed the not-a-US-person notice (sent with confirm, required there). */
  ack?: number;
  /** Confirmed transactions by step (Robinhood box actions, relays, Layerswap output). */
  txs: Record<string, string>;
  /** Our sends whose receipt isn't in yet: saved BEFORE the wait; a stale one is replaced with the same nonce. */
  pending?: Record<string, { hash: Hex; nonce: number; at: number; fn: RouteBFn }>;
  fromBlock?: string; scanned?: string; note?: string;
  /** The box's rescuePending() as last read before a send: the keeper leaves a box with a pending rescue alone. */
  rescuePending?: boolean;
  /** While rescue_requested / rescue_ready: the live state to go back to (veto, lapsed window) and what the chain said. */
  rescue?: { before: RouteBState; notBefore: number; action: number; at: number; checkedAt?: number; goneAt?: number; failedAt?: number };
  /** Throttles: the last rescuePending poll of a box holding the value, and of the late RescueExecuted check. */
  rescuePollAt?: number; lateRescueAt?: number;
  /** Cursor of the route's RescueExecuted scan for this box. */
  rescueScanned?: string;
  /** A Layerswap rescue that ran (executeRescue, action LAYERSWAP): its transaction, the block to scan from, the
   *  deposit's Layerswap id and amount (RescuedToLayerswap), and the swap GET /rescue created for it (null = none on
   *  record). The keeper follows that swap to the end (stepLsRescue); refundAt = when Layerswap's refund was seen. */
  /** STARKStock instant buy (docs/STOCK_MINT_FIRST_DESIGN.md): the on-chain order's snUser is this vault, never the
   *  buyer (the delivery backs the early mint); snUser above stays the buyer for the index, access and the payment. */
  instant?: InstantOnOrder;
  lsRescue?: {
    tx: Hex; from: string; at: number; lsId?: Hex; amount?: string; swapId?: string | null;
    checkedAt?: number; scanned?: string; homeScanned?: string; refundAt?: number; note?: string;
  };
}
const okey = (h: string) => `snb:order:${h.toLowerCase()}`;
const ukey = (sn: string) => `snb:user:${BigInt(sn).toString(16)}`;
const PKEY = "snb:pending";
const TTL = 60 * 86_400;
export const loadRouteBOrder = (h: string) => kvLoad<RouteBOrder | null>(okey(h), null);
/** Index rows (an account's orders, the unfinished orders) change with the store's compare-and-set (audit L3: a failed
 *  read used to become "empty" and the save then wiped the list; two saves at once could drop one). Nothing is evicted
 *  from the unfinished list: PENDING_MAX is enforced when an order is made (audit M1). */
async function indexSet(key: string, h: string, on: boolean, keep?: number) {
  const cur = await kvLoad<string[]>(key, []);
  if (cur.includes(h) === on) return;
  await kvMutate<string[], void>(key, () => [], (ids) => {
    if (ids.includes(h) === on) return { result: undefined };
    const next = on ? [h, ...ids] : ids.filter((x) => x !== h);
    return { next: keep ? next.slice(0, keep) : next, result: undefined };
  });
}
/** Audit round 2 M-5: the order's own Starknet account is proven to stand behind it: the keeper read, on Starknet, a
 *  transaction FROM that account that is this order's (a buy: its USDC payment, seeBuyPayment; a sale: its burn,
 *  findBurn). Nobody else can make one, so only proven orders count against an account's cap. */
export const ownerProven = (o: Pick<RouteBOrder, "snTx" | "burnTx">) => !!(o.snTx || o.burnTx);
/** An ended order the keeper still looks at for value that arrives late (AFTER_END_WATCH_MS after its end): an
 *  abandoned buy (USDG paid to its box later, audit round 2 M-5) and a returned sale (a release landing after the
 *  return, audit round 2 M-1). Pure. */
export function watchedAfterEnd(o: Pick<RouteBOrder, "side" | "state" | "history">, now: number): boolean {
  if (!(o.side === "buy" ? o.state === "abandoned" : o.state === "returned")) return false;
  const at = [...o.history].reverse().find((h) => h.state === o.state)?.at ?? 0;
  return now - at < AFTER_END_WATCH_MS;
}
const WKEY = "snb:afterend";
async function saveOrder(o: RouteBOrder) {
  const fin = FINAL_STATES.has(o.state);
  // the order's slot among the caller's unsigned orders is freed once its own account is proven (audit round 2 M-5:
  // being "engaged" by a donation to its box no longer frees it), or at its end; else the reservation's own expiry
  const free = !o.engaged && (fin || ownerProven(o));
  if (free) o.engaged = true;
  await kvSave(okey(o.hash), o, TTL);
  if (free) await unreserve(reservationId(o)).catch(() => {});
  if (free && ownerProven(o)) await kvSave(provenKey(o.snUser), Date.now(), 30 * 86_400).catch(() => {});
  // an order that ended unsigned (abandoned: nothing moved) leaves the account's list, so junk can't fill it
  await indexSet(ukey(o.snUser), o.hash, o.state !== "abandoned", 100);
  await indexSet(PKEY, o.hash, !fin);
  await indexSet(WKEY, o.hash, fin && watchedAfterEnd(o, Date.now()));
  if (hypDeliveredToStarknet(o)) {
    // the Robinhood -> Starknet lane's last proven delivery (rhToSnLane), shared by the keeper worker and the API
    const at = o.history.find((h) => h.state === o.state)?.at ?? 0;
    if (at > ((await kvLoad<number | null>(LANE_KEY, null)) ?? 0)) await kvSave(LANE_KEY, at, TTL);
  }
}

// audit M1: unsigned orders. One row of reservations { id, by, until }, changed with compare-and-set.
export interface Unsigned { id: string; by: string; until: number }
const UKEY = "snb:unsigned";
const reservationId = (o: { snUser: string; buy?: { salt: string }; sell?: { salt: string } }) => `${BigInt(o.snUser).toString(16)}:${(o.buy ?? o.sell)!.salt.toLowerCase()}`;
/** A slot for one more unsigned order: expired ones go first; refused (never evicting) when this caller already holds
 *  UNSIGNED_PER_CALLER or UNSIGNED_MAX are open in total. Pure: tested in scripts/stock-route-b.test.mjs. */
export function reserveUnsigned(list: readonly Unsigned[], e: Unsigned, nowMs: number, o: { proven?: boolean } = {}): { next: Unsigned[]; problem?: "caller" | "full" } {
  const live = list.filter((x) => x.until > nowMs);
  if (live.some((x) => x.id === e.id)) return { next: live };
  if (live.filter((x) => x.by === e.by).length >= UNSIGNED_PER_CALLER) return { next: live, problem: "caller" };
  // audit round 2 M-5: an account that already proved itself on Starknet (a finished or running order of its own,
  // PROVEN_KEY) is never refused by the shared ceiling, so a flood of unsigned orders can't lock real users out
  if (!o.proven && live.length >= UNSIGNED_MAX) return { next: live, problem: "full" };
  return { next: [...live, e] };
}
/** Audit round 2 M-5: accounts the keeper has seen pay or burn for one of their own orders (30 days). */
const provenKey = (sn: string) => `snb:proven:${BigInt(sn).toString(16)}`;
async function reserve(e: Unsigned, now: number, sn?: string) {
  const proven = sn ? !!(await kvLoad<number | null>(provenKey(sn), null).catch(() => null)) : false;
  const problem = await kvMutate<Unsigned[], "caller" | "full" | undefined>(UKEY, () => [], (cur) => { const r = reserveUnsigned(cur, e, now, { proven }); return r.problem ? { result: r.problem } : { next: r.next, result: undefined }; });
  if (problem === "caller") throw bad("You have several orders waiting for a signature: sign or let them lapse (30 minutes) before making more.", 429);
  if (problem === "full") throw bad("STARKPad stock orders are busy right now: try again in a few minutes.", 503);
}
const unreserve = (id: string) => kvMutate<Unsigned[], void>(UKEY, () => [], (cur) => (cur.some((x) => x.id === id) ? { next: cur.filter((x) => x.id !== id), result: undefined } : { result: undefined }));
/** The wallet must hold what the order spends (audit M1: before any Layerswap swap or store row is made). */
async function walletHolds(sn: string, token: string, amount: bigint, what: string) {
  const read = (entry: string) => snCall(token, entry, [sn]).then((r) => BigInt(r[0]) + (BigInt(r[1] ?? "0x0") << 128n));
  const bal = await read("balance_of").catch(() => read("balanceOf")).catch(() => { throw bad("Couldn't read your Starknet balance: try again shortly.", 503); });
  if (bal < amount) throw bad(`Your wallet doesn't hold enough ${what} for this order.`, 409);
}
/** Audit round 2 M-5: an account's orders in progress that count against its cap: unfinished AND proven to be the
 *  account's own (ownerProven). Junk named after a victim (confirmed by a stranger, a donation to its box) is never
 *  proven, so it can't close the victim's account; it counts against its caller's unsigned slots instead. Pure. */
export const accountOpenCount = (orders: readonly (RouteBOrder | null)[]) => orders.filter((x) => !!x && !FINAL_STATES.has(x.state) && ownerProven(x)).length;
/** The account's proven orders in progress and every unfinished order: both capped. Audit round 2 L-9: the account's
 *  whole list is read (it keeps at most 100), not the newest 30 junk could fill. */
async function underCaps(sn: string) {
  if ((await pendingRouteBOrders()).length >= PENDING_MAX) throw bad("STARKPad stock orders are busy right now: try again in a few minutes.", 503);
  const ids = await kvLoad<string[]>(ukey(sn), []);
  const open = accountOpenCount(await Promise.all(ids.map(loadRouteBOrder)));
  if (open >= ACCOUNT_OPEN_MAX) throw bad(`You have ${open} orders in progress: wait for one to finish.`, 429);
}
const LANE_KEY = "snb:lane:rhsn:delivered";
let laneCache: { at: number; v: LaneStatus } | null = null;
/** The Robinhood -> Starknet lane as route B's own orders saw it (rule: rhToSnLane in lib/starknet/stockRouteB.ts);
 *  cached 15 s, reads at most the 300 newest pending orders beside every unsigned one (audit M1: unsigned orders in
 *  front could hide the waiting ones). */
export async function routeBLaneStatus(now = Date.now()): Promise<LaneStatus> {
  if (laneCache && now >= laneCache.at && now - laneCache.at < 15_000) return laneCache.v;
  const ids = (await pendingRouteBOrders()).slice(0, 300 + UNSIGNED_MAX);
  const orders = (await Promise.all(ids.map(loadRouteBOrder))).filter((x): x is RouteBOrder => !!x);
  const v = rhToSnLane(orders, await kvLoad<number | null>(LANE_KEY, null), now);
  laneCache = { at: now, v };
  return v;
}
export const resetRouteBLaneCache = () => { laneCache = null; };
export const pendingRouteBOrders = () => kvLoad<string[]>(PKEY, []);
/** An account's orders. Anyone can ask for any account, so an order nobody signed yet ("confirmed") is NOT listed
 *  (audit H1: its hash was readable before its owner signed); the owner's page follows it by the hash it was given. */
export async function routeBUserOrders(sn: string) {
  const ids = await kvLoad<string[]>(ukey(sn32(sn)), []);
  return (await Promise.all(ids.slice(0, 30).map(loadRouteBOrder))).filter((x): x is RouteBOrder => !!x && x.state !== "confirmed").map(routeBView);
}

const RANK: Record<"buy" | "sell", Partial<Record<RouteBState, number>>> = {
  buy: { confirmed: 0, submitted: 1, ls_pending: 2, funded: 3, expired: 4, bought: 5, refunding: 5, relaying: 6, refund_relaying: 6, ls_failed: 6, rescue_requested: 7, rescue_ready: 8, rescue_ls: 8.5, delivered: 10, refunded: 10, ls_refunded: 10, abandoned: 10, rescued: 10 },
  sell: { confirmed: 0, submitted: 1, burned: 2, held: 3, released: 4, returning: 5, sold: 5, ls_pending: 6, ls_failed: 7, home_refunded: 8, flushing: 9, rescue_requested: 7, rescue_ready: 8, rescue_ls: 8.5, delivered: 10, returned: 10, refunded: 10, abandoned: 10, rescued: 10 },
};
/** Forward only (a lagging RPC read can't move an order back), with a timeline entry per state. */
type MoveEv = { tx?: string; chain?: TimelineEntry["chain"]; note?: string; receipt?: string };
function move(io: { now(): number }, o: RouteBOrder, s: RouteBState, ev?: MoveEv) {
  if ((RANK[o.side][s] ?? -1) <= (RANK[o.side][o.state] ?? -1)) {
    if (ev?.receipt && o.state === s) o.receipts[s] ??= ev.receipt;
    return;
  }
  enter(io, o, s, ev);
}
function enter(io: { now(): number }, o: RouteBOrder, s: RouteBState, ev?: MoveEv) {
  o.state = s;
  o.history.push({ state: s, at: io.now(), ...(ev?.tx ? { tx: ev.tx } : {}), ...(ev?.chain ? { chain: ev.chain } : {}), ...(ev?.note ? { note: ev.note } : {}) });
  if (ev?.receipt) o.receipts[s] = ev.receipt;
}

/** The order as the page sees it: the status timeline; a trade/balance row only with the Starknet success receipt. */
export function routeBView(o: RouteBOrder) {
  return {
    hash: o.hash, side: o.side, ticker: o.ticker, box: o.box, created: o.created, lsSwapId: o.ls.id, quote: o.quote, txs: o.txs, note: o.note ?? null,
    ...(o.side === "buy" ? { funding: o.ls.src === "ETH" ? { path: "eth", wei: o.ls.wei ?? null } : { path: "usdc" } } : {}),
    ...(o.instant ? { instant: { vault: o.instant.vault, shares: o.instant.shares, firmPx6: o.instant.firmPx6, livePx6: o.instant.livePx6, state: o.instant.state ?? "quoted", mintTx: o.instant.mintTx ?? null, convertTx: o.instant.convertTx ?? null } } : {}),
    rescuePending: o.rescuePending === true, rescue: o.rescue ? { notBefore: o.rescue.notBefore, action: o.rescue.action, before: o.rescue.before } : null,
    // a Layerswap rescue that ran: its swap (the page reads it keylessly) and Layerswap's support path
    lsRescue: o.lsRescue ? { tx: o.lsRescue.tx, lsId: o.lsRescue.lsId ?? null, amount: o.lsRescue.amount ?? null, swapId: o.lsRescue.swapId ?? null, support: LS_SUPPORT_URL } : null,
    ...timeline(o),
  };
}

// ───────────────────────────── quotes and confirm ─────────────────────────────

/** POST quote {side, ticker, amount, slippageBps?}: preview only (no swap created). */
/** Speed: run steps at once but report failures in the listed order (the first listed failure wins, as when they ran
 *  one after another), so a held lane still reads as the hold, never as a later step's side effect. */
type Settled<T> = { ok: true; v: T } | { ok: false; e: unknown };
export const settled = <T,>(p: Promise<T>): Promise<Settled<T>> => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
export const unsettle = <T,>(r: Settled<T>): T => { if (r.ok) return r.v; throw r.e; };
export async function allInOrder<const T extends readonly unknown[]>(ps: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const rs = await Promise.all(ps.map((p) => settled(Promise.resolve(p))));
  return rs.map(unsettle) as { -readonly [K in keyof T]: Awaited<T[K]> };
}
export async function stockRouteBQuote(body: unknown) {
  const c = need();
  const b = (body ?? {}) as Record<string, unknown>;
  const s = stockOf(c, b.ticker), sl = slip(b.slippageBps);
  // speed 2026-12-19: the price gate's inputs (the feed, the multiplier, the off-hours pool samples) start now, beside
  // the route reads, instead of after them; priceOk below reads them again from the warm caches, at its own clock
  if (s.token.toLowerCase() !== USDG.toLowerCase()) { void referenceReady(s.ticker, s.token).catch(() => false); void offHoursPoolRef(s.ticker).catch(() => null); }
  if (b.side === "buy") {
    const amount6 = uint(b.amount, "the USDC to spend");
    if (amount6 < MIN_ORDER_USD6) throw bad("The smallest order is $5.");
    if (amount6 > MAX_BUY_USD6) throw bad(BUY_TOO_BIG);
    // owner 2026-12-14: the Starknet fee split (buySplit; 0 since 2026-12-15), the rest (net6) to Layerswap
    const { fee6: extra6, net6 } = buySplit(amount6);
    // speed (owner 2026-12-15 "make sure quoting price is super fast"): the gates, the funding limits, the route gates,
    // the fee and the USDC path's limits and quote all start at once (they were one after another). The USDC-path reads
    // are used only when that path is picked; their errors are reported in the same order as before (gates first).
    const usdcLim = settled(withinLimits("in", net6)), usdcQ = settled(lsQuote("in", net6));
    const [, funded, , feeBps] = await allInOrder([openForOrders(c, "buy"), pickBuyFunding(fundingIo, net6), routeGates(c), orderFeeBps(c)] as const);
    // the funding leg, from Layerswap's live limits: USDC direct when it fits, else through ETH, else refused
    const { pick, limits: fl } = funded;
    if ("refuse" in pick) throw bad(pick.refuse, 400, { maxUsd6: pick.maxUsd6.toString() });
    let limits: { min: string; max: string }, q: Awaited<ReturnType<typeof lsQuote>>, leg: EthLeg | null = null;
    if (pick.path === "usdc") [limits, q] = await allInOrder([usdcLim.then(unsettle), usdcQ.then(unsettle)] as const);
    else {
      let taker = QUOTE_TAKER_SN;
      try { if (b.snUser) taker = snUser32(String(b.snUser)); } catch { /* a quote without a valid wallet prices for the stand-in */ }
      leg = await ethLeg(fundingIo, { amount6: net6, taker, quoteOnly: true, limits: fl });
      q = leg.q;
      limits = { min: (fl.eth?.min6 ?? 0n).toString(), max: pick.maxUsd6.toString() };
    }
    const slowOrDear = legOutOfBounds({ amountIn6: net6, receive6: q.receive, etaS: q.seconds });
    if (slowOrDear) throw bad(slowOrDear, 503);
    const funding = fundingWireOf(pick.path, pick.maxUsd6, leg);
    const kin = buyAmountIn(q.receive, { keeperFee: c.keeperFee.buy, feeBps, minIn: 0n }) ?? 0n;
    const k = await kyberPreview(USDG, s.token, kin);
    await priceOk(s, kin, k.out);
    // every floor is net of the platform fee: the box swaps what is left after it
    const f = floors(() => buyFloors({ lsReceive: q.receive, lsMinReceive: q.minReceive, kyberIn: kin, kyberOut: k.out, slippageBps: sl, keeperFee: c.keeperFee.buy, feeBps }));
    // STARKStock instant buy: asked for by the page only behind its flag; offered on the USDC path only (undefined = off)
    const instant = b.instant === true && instantServerOn() ? (pick.path === "usdc" ? await instantQuote({ ticker: s.ticker, usdcIn6: amount6, feeBps }) : { ok: false, reason: "Instant isn't available for this buy right now. The standard buy is." }) : undefined;
    return { ...(instant ? { instant } : {}), side: "buy", ticker: s.ticker, symbol: s.symbol, decimals: s.decimals, pay: amount6.toString(), expect: f.expectOut.toString(), min: f.minOut.toString(), minIn: f.minIn.toString(), minRate: f.minRate.toString(),
      keeperFee: c.keeperFee.buy.toString(), feeBps, seconds: q.seconds + OUR_LEGS_S.buy, limits, risks: leg ? [LS_REFUND_RISK, ETH_REFUND_NOTE] : [LS_REFUND_RISK], costs: { layerswapUsd: q.feeUsd, keeperUsdg: c.keeperFee.buy.toString(), feeBps, ...feeCost("buy", { feeBps, keeperFee: c.keeperFee.buy, minIn: f.minIn }), extraFee6: extra6.toString(), ...ethCosts(leg) },
      funding, ...(leg ? { fundingNote: ETH_PATH_NOTE } : {}) };
  }
  if (b.side === "sell") {
    const amount = uint(b.amount, "the amount to sell");
    // speed (owner 2026-12-15): the gate, the room, the fee, the route gates and the stock's price all start at once
    const [, room, feeBps, k, gates] = await allInOrder([openForOrders(c, "sell"), sellRoom(c, s.router, amount), orderFeeBps(c), kyberPreview(s.token, USDG, amount), routeGates(c)] as const);
    await priceOk(s, k.out, amount);
    // lsAmount (what Layerswap is sent, and so "Minimum you get") is the floor proceeds less the platform and keeper fees
    const f = floors(() => sellFloors({ kyberOut: k.out, slippageBps: sl, keeperFee: c.keeperFee.sell, feeBps }));
    if (f.lsAmountMax < MIN_ORDER_USD6) throw bad("The smallest sale is about $5.");
    const [limits, q] = await allInOrder([withinLimits("out", f.lsAmountMax), lsQuote("out", f.lsAmountMax)] as const);
    const cap = overLsCap(f.lsAmountMax, gates.maxLsDeposit);
    if (cap) throw bad(cap);
    const slowOrDear = legOutOfBounds({ amountIn6: f.lsAmountMax, receive6: q.receive, etaS: q.seconds });
    if (slowOrDear) throw bad(slowOrDear, 503);
    return { side: "sell", ticker: s.ticker, symbol: s.symbol, pay: amount.toString(), expect: q.receive.toString(), min: q.minReceive.toString(), minOut: f.minOut.toString(), lsAmount: f.lsAmountMax.toString(),
      keeperFee: c.keeperFee.sell.toString(), feeBps, waitS: room.waitS, seconds: q.seconds + OUR_LEGS_S.sell + room.waitS, limits, risks: [LS_REFUND_RISK], costs: { layerswapUsd: q.feeUsd, keeperUsdg: c.keeperFee.sell.toString(), feeBps, ...feeCost("sell", { feeBps, keeperFee: c.keeperFee.sell, minOut: f.minOut }), hyperlaneStrk: "0" } };
  }
  throw bad("Send side buy or sell.");
}

const rh = rhClient;
/** "STARKPad fee" in USDG for the quote and the order's saved costs (orderFeeUsdg: from the order's own numbers). */
const feeCost = (side: "buy" | "sell", o: Parameters<typeof orderFeeUsdg>[1]): Record<string, string> => {
  const v = orderFeeUsdg(side, o);
  return v === null ? {} : { feeUsdg: v.toString() };
};
/** What the page and the browser's checks get about the funding leg (FundingWire). */
const fundingWireOf = (path: "usdc" | "eth", maxUsd6: bigint, leg: EthLeg | null): FundingWire =>
  leg ? { path, maxUsd6: maxUsd6.toString(), wei: leg.wei.toString(), swapCalls: leg.swapCalls.length } : { path, maxUsd6: maxUsd6.toString() };
/** The ETH path's extra costs: the Starknet pool fee and impact (%, null = unmeasured), the ETH deposited and the ETH the
 *  swap is expected to leave in the wallet above it (the user's, never the order's). */
const ethCosts = (leg: EthLeg | null): Record<string, string | number> => leg ? {
  ethDepositWei: leg.wei.toString(), ethLeftoverWei: (leg.ethExpected > leg.wei ? leg.ethExpected - leg.wei : 0n).toString(),
  ...(leg.poolFeesPct !== null ? { swapPoolFeePct: leg.poolFeesPct } : {}), ...(leg.priceImpactPct !== null ? { swapImpactPct: leg.priceImpactPct } : {}),
} : {};
const BUY_TOO_BIG = `Too large for one order: STARKPad takes at most $${(Number(MAX_BUY_USD6) / 1e6).toLocaleString("en-US")} per buy.`;
/** Audit round 2 L-10: the floors' own refusals ("Too small", "No price") are the caller's 400, never a 500. */
function floors<T>(f: () => T): T {
  try { return f(); } catch (e) { throw bad(plain(e, "This amount can't be quoted right now: try another."), 400); }
}
/** A message of ours, or a plain one for a parser's own error (audit L7: a BigInt syntax error text reached the page). */
const plain = (e: unknown, fallback: string) => (e instanceof SyntaxError || e instanceof RangeError || e instanceof TypeError || !(e instanceof Error) ? fallback : e.message);

/** L5: the route's release limit must take this sale (refused over the per-sale cap; a wait above what's free now).
 *  Audit 2026-12-11 M-1: bucket(router) is only the PUBLIC part now; the reserve is availableSale(router).
 *  Audit round 2 H-1: the cap is the public part's (a release larger than it is stuck once its order ended). */
async function sellRoom(c: RouteBConfig, router: Address, amount: bigint) {
  const [b, available, paused] = await Promise.all([
    rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "bucket", args: [router] }),
    rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "available", args: [router] }),
    rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "paused" }),
  ]).catch(() => { throw bad("Couldn't read the release limit: try again shortly.", 503); });
  // audit round 2 H-1 (web stopgap until the contract fix ships, and kept after it): a sale is sized against the
  // PUBLIC part only (bucket(router).capacity and available(router)), so its release can always pass without an
  // announcement, whatever happens to the quote, the keeper or the deadline
  const r = sellCap({ amount, capacity: b[0], available, windowS: b[2], paused });
  if (r.refuse) throw bad(r.refuse);
  return r;
}

/** POST confirm {side, ticker, amount, snUser, salt, slippageBps?}: the order, its Layerswap swap (created once per
 *  (snUser, salt)), its box and the exact Starknet calls. The browser re-derives and checks all of it before signing. */
export async function stockRouteBConfirm(body: unknown, caller = "") {
  const c = need();
  const b = (body ?? {}) as Record<string, unknown>;
  const sn = sn32(b.snUser);
  const salt = String(b.salt ?? "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt) || BigInt(salt) === 0n) throw bad("Send a fresh 32-byte salt.");
  const ckey = `snb:conf:${BigInt(sn).toString(16)}:${salt.toLowerCase()}`;
  return once(ckey, async () => {
    const seen = await kvLoad<string | null>(ckey, null);
    if (seen) {
      const o = await loadRouteBOrder(seen);
      if (o) return confirmAnswer(c, o, await callsOf(c, o));
    }
    const s = stockOf(c, b.ticker), sl = slip(b.slippageBps);
    if (b.side !== "buy" && b.side !== "sell") throw bad("Send side buy or sell.");
    const now = Math.floor(Date.now() / 1000);
    // audit M1: before anything is made for this request (a Layerswap swap, store rows), the wallet must hold what the
    // order spends, the caps must have room, and the order takes one of the caller's unsigned slots
    const spend = b.side === "buy" ? uint(b.amount, "the USDC to spend") : uint(b.amount, "the amount to sell");
    if (b.side === "buy" && spend > MAX_BUY_USD6) throw bad(BUY_TOO_BIG);
    await openForOrders(c, b.side);
    await Promise.all([walletHolds(sn, b.side === "buy" ? SN_USDC : s.sToken, spend, b.side === "buy" ? "USDC" : s.symbol), underCaps(sn)]);
    const rid = `${BigInt(sn).toString(16)}:${salt.toLowerCase()}`;
    // the caller's bucket, never its address
    const by = caller ? crypto.createHash("sha256").update(caller).digest("hex").slice(0, 16) : "-";
    await reserve({ id: rid, by, until: Date.now() + (ORDER_TTL_S + Number(UNSIGNED_GRACE_S) + 300) * 1000 }, Date.now(), sn);
    try {
    const [fromBlock, snFromBlock] = await Promise.all([
      rh().getBlockNumber().then(String, () => undefined),
      // where the hint-free search for a sale's burn starts (audit H1)
      snRpc<number>("starknet_blockNumber", []).then((n) => (Number.isSafeInteger(Number(n)) ? Number(n) : undefined), () => undefined),
    ]);
    // audit round 2 M-11: a sale needs its Starknet start block (the hint-free burn search starts there): unread = 503
    if (b.side !== "buy" && snFromBlock === undefined) throw bad("Couldn't read Starknet right now: try again shortly.", 503);
    let o: RouteBOrder, calls: SnCall[];
    if (b.side === "buy") {
      const amount6 = uint(b.amount, "the USDC to spend");
      if (amount6 < MIN_ORDER_USD6) throw bad("The smallest order is $5.");
      const { fee6: extra6, net6 } = buySplit(amount6);
      // re-checked at confirm from Layerswap's live limits (they move): an order is never made that its funding leg
      // can't carry, and never on another path than the one the page quoted (the user re-reads the quote first)
      const { pick, limits: fl } = await pickBuyFunding(fundingIo, net6);
      if ("refuse" in pick) throw bad(pick.refuse, 400, { maxUsd6: pick.maxUsd6.toString() });
      // STARKStock instant buy: only behind the server flag and only on the USDC path (the refund must reach the vault)
      if (b.instant === true && (!instantServerOn() || pick.path !== "usdc")) throw bad("Instant isn't available for this buy right now. The standard buy is.", 409, { instantRefused: true });
      if ((b.path === "usdc" || b.path === "eth") && b.path !== pick.path) throw bad(pick.path === "eth" ? "Layerswap's direct USDC limit changed: this buy now goes through ETH. Check the new quote." : "Layerswap's limits changed: check the new quote.", 409);
      // order.feeBps = the route's fee right now: the MOST this order pays (the box charges min(this, feeBps()))
      let q: Awaited<ReturnType<typeof lsQuote>>, feeBps: number, leg: EthLeg | null = null;
      if (pick.path === "usdc") [, q, , feeBps] = await Promise.all([withinLimits("in", net6), lsQuote("in", net6), routeGates(c), orderFeeBps(c)]);
      else {
        [leg, , feeBps] = await Promise.all([ethLeg(fundingIo, { amount6: net6, taker: sn, quoteOnly: false, limits: fl }), routeGates(c), orderFeeBps(c)]);
        q = leg.q;
      }
      const slowOrDear = legOutOfBounds({ amountIn6: net6, receive6: q.receive, etaS: q.seconds });
      if (slowOrDear) throw bad(slowOrDear, 503);
      // the instant gate again, at confirm (caps, room, price, the same newOrdersProblem rule), before any swap is made
      const ic = b.instant === true ? await instantConfirm({ ticker: s.ticker, usdcIn6: amount6, feeBps }) : null;
      if (ic && "refused" in ic) throw bad(ic.refused, 409, { instantRefused: true });
      const inst = ic && !("refused" in ic) ? ic : null;
      const onChain = inst ? snUser32(inst.vault) : sn, slB = inst ? MF_INSTANT.backingSlippageBps : sl;
      const kin = buyAmountIn(q.receive, { keeperFee: c.keeperFee.buy, feeBps, minIn: 0n }) ?? 0n;
      const k = await kyberRouteLive(USDG, s.token, kin, null); // confirm: the live price, never the quotes' 8 s cache
      await priceOk(s, kin, k.out);
      const f = floors(() => buyFloors({ lsReceive: q.receive, lsMinReceive: q.minReceive, kyberIn: kin, kyberOut: k.out, slippageBps: slB, keeperFee: c.keeperFee.buy, feeBps }));
      const B: BuyOrder = { snUser: onChain, stock: s.token, minIn: f.minIn, minRate: f.minRate, keeperFee: c.keeperFee.buy, feeBps, deadline: BigInt(now + ORDER_TTL_S), salt: salt as Hex, lane: LANE_STANDARD };
      const box = buyBoxOf(c, B), hash = buyHash(B);
      const d = await lsFetch<LsCreated>("/swaps", { method: "POST", body: JSON.stringify(leg ? {
        source_network: LS_NETWORK.starknet, source_token: "ETH", destination_network: LS_NETWORK.robinhood, destination_token: "USDG", amount: weiDec8(leg.wei),
        source_address: sn, destination_address: box, refund_address: sn, reference_id: hash, refuel: false,
      } : {
        source_network: LS_NETWORK.starknet, source_token: "USDC", destination_network: LS_NETWORK.robinhood, destination_token: "USDG", amount: dec6(net6),
        source_address: sn, destination_address: box, refund_address: onChain, reference_id: hash, refuel: false,
      }) });
      const chk = leg ? checkEthBuySwap(d.swap, { box, snUser: sn, wei: leg.wei }) : checkBuySwap(d.swap, { box, snUser: onChain, amount6: net6 });
      if (chk.problems.length) throw bad(`Layerswap's swap didn't check out (${chk.problems.join(", ")}): nothing was sent.`, 502);
      // the swap's own guarantee must cover the order's minIn (its quote can move between our quote and the create)
      if (d.quote && to6(d.quote.min_receive_amount) < B.minIn) throw bad("Layerswap's price moved: try again.", 409);
      const dep = (d.deposit_actions ?? []).find((x) => x.step === "deposit" || x.type === "transfer");
      if (!dep) throw bad("Layerswap returned no deposit to sign.", 503);
      const seq = lsSequence(d.swap);
      if (seq === null) throw bad("Layerswap's swap has no sequence number to check the deposit against: nothing was sent.", 502);
      try {
        // the ETH path: the Starknet swap first (at least `wei` ETH to the user or nothing happens), then Layerswap's
        // own ETH deposit; the USDC path is exactly Layerswap's USDC deposit, as before
        calls = [...buyFeeCall(SN_USDC, extra6), ...(leg ? [...leg.swapCalls, ...ethDepositCalls(dep, { wei: leg.wei, sequence: seq })] : buyDepositCalls(dep, { usdc: SN_USDC, amount6: net6, sequence: seq }))];
      } catch (e) {
        throw bad(`${plain(e, "Layerswap's deposit is unreadable.")} Nothing was sent.`, 502);
      }
      o = { hash, side: "buy", ticker: s.ticker, snUser: sn, created: Date.now(), buy: buyToWire(B), box, homeBox: homeBoxOf(c, onChain),
        extraFee6: extra6.toString(),
        ls: { id: d.swap.id, amount6: net6.toString(), receive6: q.receive.toString(), minReceive6: q.minReceive.toString(), seq: seq.toString(), ...(leg ? { src: "ETH" as const, wei: leg.wei.toString(), swapCalls: leg.swapCalls } : {}) },
        quote: { expect: f.expectOut.toString(), min: f.minOut.toString(), seconds: q.seconds + OUR_LEGS_S.buy, costs: { layerswapUsd: q.feeUsd, keeperUsdg: c.keeperFee.buy.toString(), feeBps: B.feeBps, ...feeCost("buy", B), extraFee6: extra6.toString(), ...ethCosts(leg) } },
        state: "confirmed", history: [{ state: "confirmed", at: Date.now() }], receipts: {}, txs: {}, fromBlock, snFromBlock, by, stockRef: c.stocks[s.ticker] };
      // the instant ledger row (the minter mints only against these exact calls, from this buyer) before the answer leaves
      if (inst) o.instant = await instantRecord({ hash, ticker: s.ticker, vault: inst.vault, decimals: inst.decimals, buyer: sn, q: inst.q, calls });
    } else {
      const amount = uint(b.amount, "the amount to sell");
      const [, feeBps] = await Promise.all([sellRoom(c, s.router, amount), orderFeeBps(c)]);
      const k = await kyberRouteLive(s.token, USDG, amount, null); // confirm: the live price, never the quotes' 8 s cache
      await priceOk(s, k.out, amount);
      const f = floors(() => sellFloors({ kyberOut: k.out, slippageBps: sl, keeperFee: c.keeperFee.sell, feeBps }));
      if (f.lsAmountMax < MIN_ORDER_USD6) throw bad("The smallest sale is about $5.");
      const [, dstate, gates] = await Promise.all([withinLimits("out", f.lsAmountMax), depositoryState(c), routeGates(c)]);
      if (dstate.paused) throw bad("Layerswap has paused deposits: try again later.", 503);
      const cap = overLsCap(f.lsAmountMax, gates.maxLsDeposit);
      if (cap) throw bad(cap);
      const homeBox = homeBoxOf(c, sn);
      const d = await lsFetch<LsCreated>("/swaps", { method: "POST", body: JSON.stringify({
        source_network: LS_NETWORK.robinhood, source_token: "USDG", destination_network: LS_NETWORK.starknet, destination_token: "USDC", amount: dec6(f.lsAmountMax),
        destination_address: sn, refund_address: homeBox, use_depository: true, reference_id: `${sn}:${salt}`, refuel: false,
      }) });
      const dep = (d.deposit_actions ?? []).find((x) => x.step === "deposit" || x.type === "transfer");
      if (!dep) throw bad("Layerswap returned no deposit for the sale.", 503);
      const chk = checkSellSwap(d.swap, dep, { snUser: sn, homeBox, lsDepository: c.lsDepository, receivers: dstate.receivers });
      if (chk.problems.length || !chk.args) throw bad(`Layerswap's swap didn't check out (${chk.problems.join(", ")}): nothing was sent.`, 502);
      const a = chk.args;
      // the box pays exactly what Layerswap encoded: never more than a floor fill can pay, never far less than asked
      if (a.amount > f.lsAmountMax || a.amount * 10_000n < f.lsAmountMax * 9_990n) throw bad("Layerswap changed the sale amount: try again.", 409);
      const created = Date.parse(d.swap.created_date ?? "") || Date.now();
      const S: SellOrder = { snUser: sn, token: s.token, amount, minOut: f.minOut, keeperFee: c.keeperFee.sell, feeBps, deadline: BigInt(now + ORDER_TTL_S),
        lsId: a.id, lsReceiver: a.receiver, lsAmount: a.amount, lsExpiry: BigInt(Math.floor(created / 1000) + LS_EXPIRY_S), lsAll: false, salt: salt as Hex, lane: LANE_STANDARD };
      const box = sellBoxOf(c, S), hash = sellHash(S);
      const q = d.quote ? { receive: to6(d.quote.receive_amount), minReceive: to6(d.quote.min_receive_amount) } : await lsQuote("out", a.amount);
      // the cost bound again on the swap actually created (its ETA was bounded at the quote just before)
      const slowOrDear = legOutOfBounds({ amountIn6: a.amount, receive6: q.receive, etaS: 1 });
      if (slowOrDear) throw bad(slowOrDear, 503);
      calls = sellCallsB({ sToken: s.sToken, box, amount, zeroFeeHook: c.zeroFeeHook });
      o = { hash, side: "sell", ticker: s.ticker, snUser: sn, created: Date.now(), sell: sellToWire(S), box, homeBox,
        ls: { id: d.swap.id, amount6: a.amount.toString(), receive6: q.receive.toString(), minReceive6: q.minReceive.toString(), seq: BigInt(a.id).toString() },
        quote: { expect: q.receive.toString(), min: q.minReceive.toString(), seconds: 30, costs: { keeperUsdg: c.keeperFee.sell.toString(), feeBps: S.feeBps, ...feeCost("sell", S), hyperlaneStrk: "0" } },
        state: "confirmed", history: [{ state: "confirmed", at: Date.now() }], receipts: {}, txs: {}, fromBlock, snFromBlock, by, stockRef: c.stocks[s.ticker] };
    }
    if (b.ack === true) o.ack = Date.now();
    await saveOrder(o);
    await kvSave(ckey, o.hash, TTL);
    return confirmAnswer(c, o, calls);
    } catch (e) {
      await unreserve(rid).catch(() => {}); // no order was made: the slot is free again
      throw e;
    }
  });
}
async function callsOf(c: RouteBConfig, o: RouteBOrder): Promise<SnCall[]> {
  if (o.side === "sell") return sellCallsB({ sToken: c.stocks[o.ticker].sToken, box: o.box, amount: BigInt(o.sell!.amount), zeroFeeHook: c.zeroFeeHook });
  if (!LS_SWAP_ID.test(o.ls.id)) throw bad("Layerswap returned no deposit to sign.", 503);
  const d = await lsFetch<{ deposit_actions?: LsAction[] } | LsAction[]>(`/swaps/${encodeURIComponent(o.ls.id)}/deposit_actions`).catch(() => null);
  const acts = Array.isArray(d) ? d : (d?.deposit_actions ?? []);
  const dep = acts.find((x) => x.step === "deposit" || x.type === "transfer");
  if (!dep || !o.ls.seq) throw bad("Layerswap returned no deposit to sign.", 503);
  try {
    const fee = buyFeeCall(SN_USDC, BigInt(o.extraFee6 ?? "0"));
    if (o.ls.src === "ETH") return [...fee, ...(o.ls.swapCalls ?? []), ...ethDepositCalls(dep, { wei: BigInt(o.ls.wei ?? "0"), sequence: BigInt(o.ls.seq) })];
    return [...fee, ...buyDepositCalls(dep, { usdc: SN_USDC, amount6: BigInt(o.ls.amount6), sequence: BigInt(o.ls.seq) })];
  } catch (e) {
    throw bad(`${plain(e, "Layerswap's deposit is unreadable.")} Nothing was sent.`, 502);
  }
}
/** Everything the browser needs to re-derive the order hash and box from its own copy of stockRouteB.json. */
const confirmAnswer = (c: RouteBConfig, o: RouteBOrder, calls: SnCall[]) => ({
  hash: o.hash, side: o.side, ticker: o.ticker, order: o.buy ?? o.sell, box: o.box, homeBox: o.homeBox, lsSwapId: o.ls.id, calls, quote: o.quote,
  route: c.route, lsDepository: c.lsDepository, lsSequence: o.ls.seq ?? null, lsWatchdog: LS_SN_WATCHDOG,
  ...(o.instant ? { instant: { vault: o.instant.vault, orderId: o.instant.orderId, firmPx6: o.instant.firmPx6, shares: o.instant.shares, livePx6: o.instant.livePx6, expiresAt: o.instant.expiresAt, slippageBps: MF_INSTANT.backingSlippageBps } } : {}),
  ...(o.ls.src === "ETH" ? { risks: [LS_REFUND_RISK, ETH_REFUND_NOTE], funding: { path: "eth", wei: o.ls.wei, swapCalls: o.ls.swapCalls?.length ?? 0 } as FundingWire, fundingNote: ETH_PATH_NOTE } : { risks: [LS_REFUND_RISK] }),
});

// ───────────────────────────── config and rescue (design §11.2) ─────────────────────────────

/** Dark like everything else (404), but neither needs the keeper: a rescue is the user's own way out. */
function deployed(): RouteBConfig {
  const c = stockRouteBConfig();
  if (!stockRouteBEnabled() || !c) throw bad("Not found.", 404);
  return c;
}
const usd6 = (v: bigint) => Number(v) / 1e6;
let configCache: { at: number; body: unknown } | null = null;
/** GET /config: addresses, stocks, fees, live Layerswap limits, the route's gates, the flag and health (cached 30 s).
 *  The browser still checks every order against its OWN bundled stockRouteB.json, never against this. */
export async function stockRouteBConfigView(now = Date.now()) {
  const c = deployed();
  if (configCache && now - configCache.at < 30_000) return configCache.body;
  const [buy, sell, gates, fee, times, fund] = await Promise.all([
    lsLimits("in").catch(() => null), lsLimits("out").catch(() => null),
    Promise.all([
      rh().readContract({ address: c.route, abi: routeAbi, functionName: "laneOn", args: [LANE_STANDARD] }),
      rh().readContract({ address: c.route, abi: routeAbi, functionName: "maxLsDeposit" }),
    ]).catch(() => null),
    // the platform fee from the chain; the bundled number (the kit's 50) only until the first read
    readRouteFeeBps(c, undefined, now).catch(() => null),
    routeTimes(c).catch(() => null),
    readFundingLimits(fundingIo).catch(() => null),
  ]);
  const safety = await stockRouteBSafety(now);
  const body = {
    ...stockRouteBHealth(), ...safety, live: (stockRouteBLive() || safety.keeper === true) && gates?.[0] === true,
    route: c.route, buyImpl: c.buyImpl, sellImpl: c.sellImpl, homeImpl: c.homeImpl, ism: c.ism, lsDepository: c.lsDepository,
    usdg: c.usdg, zeroFeeHook: c.zeroFeeHook, venues: c.venues, stocks: c.stocks,
    keeperFee: { buy: c.keeperFee.buy.toString(), sell: c.keeperFee.sell.toString() }, feeBps: fee ?? c.feeBps, feeFromChain: fee !== null,
    // RhStockRoute's own delays, in seconds (unread = null, "-" on the page): the keeper-only period after an order
    // ends, and how long after it lands a rescue can run (to an EVM address / through Layerswap)
    exitGraceS: times ? Number(times.exitGrace) : null, rescueDelayEvmS: times ? Number(times.rescueDelayEvm) : null, rescueDelayS: times ? Number(times.rescueDelay) : null,
    // unread = absent ("-" on the page), never a made-up number
    limits: { buy: buy ? { min: usd6(buy.min6), max: usd6(buy.max6) } : {}, sell: sell ? { min: usd6(sell.min6), max: usd6(sell.max6) } : {} },
    // the largest buy the funding leg carries right now (USDC direct, or through ETH when that is larger); shown on the
    // page before the user types, re-checked at quote and confirm. Unread = absent.
    ...(fund && (fund.usdc || fund.eth) ? { buyMax: usd6(fundingMaxUsd6(fund, ethLegOn())), buyVia: { usdc: fund.usdc ? usd6(fund.usdc.max6) : null, eth: ethLegOn() && fund.eth ? usd6(fund.eth.max6) : null } } : {}),
    laneOn: gates ? gates[0] : null, maxLsDeposit: gates ? gates[1].toString() : null,
    risks: [LS_REFUND_RISK],
  };
  configCache = { at: now, body };
  return body;
}

/** RhStockRoute's immutables that set when things open (read once per route: they can't change). */
let timesCache: { route: string; v: { exitGrace: bigint; rescueDelay: bigint; rescueDelayEvm: bigint } } | null = null;
async function routeTimes(c: Pick<RouteBConfig, "route">) {
  if (timesCache?.route === c.route) return timesCache.v;
  const pc = rh();
  const [exitGrace, rescueDelay, rescueDelayEvm] = await Promise.all([
    pc.readContract({ address: c.route, abi: routeAbi, functionName: "EXIT_GRACE" }),
    pc.readContract({ address: c.route, abi: routeAbi, functionName: "RESCUE_DELAY" }),
    pc.readContract({ address: c.route, abi: routeAbi, functionName: "RESCUE_DELAY_EVM" }),
  ]);
  const v = { exitGrace: BigInt(exitGrace), rescueDelay: BigInt(rescueDelay), rescueDelayEvm: BigInt(rescueDelayEvm) };
  timesCache = { route: c.route, v };
  return v;
}
/** How long after it lands a rescue becomes executable (RhStockRoute.handle): RESCUE_DELAY_EVM when it pays an EVM
 *  address, RESCUE_DELAY through Layerswap. Pure. */
export const rescueDelayFor = (action: "pay" | "layerswap", t: { rescueDelay: bigint; rescueDelayEvm: bigint }) => (action === "pay" ? t.rescueDelayEvm : t.rescueDelay);

/** The mailbox's quote for the rescue message with the zero-fee hook (hook_metadata Some(empty), hook Some(hook)): must
 *  be 0, or the request (sent with fee 0) would only revert. */
async function rescueFee(mailbox: string, route: Address, body: Hex, zeroFeeHook: string): Promise<bigint> {
  const r = await snCall(mailbox, "quote_dispatch", [hexFelt(4663), ...u256(BigInt(route)), ...snBytes(body), "0x0", "0x0", "0x0", "0x0", hexFelt(BigInt(zeroFeeHook))])
    .catch(() => { throw bad("Couldn't read Hyperlane's fee on Starknet: try again shortly.", 503); });
  if (!Array.isArray(r) || r.length < 2) throw bad("Couldn't read Hyperlane's fee on Starknet: try again shortly.", 503);
  return BigInt(r[0]) + (BigInt(r[1]) << 128n);
}

/** What GET /rescue?action=layerswap saved for each rescue swap it created (key: the swap's Layerswap deposit id): the
 *  keeper maps the box's RescuedToLayerswap(lsId) back to the swap with it. */
interface LsRescueOffer { swapId: string; hash: Hex; box: Address; amount6: string; lsExpiry: string; at: number }
const lsrKey = (lsId: string) => `snb:lsr:${BigInt(lsId).toString(16)}`;
export const LS_DOWN_NOTE = "Couldn't reach Layerswap to set up the rescue swap. Nothing was created or sent: try again shortly, or use the pay rescue.";
/** A keyless swap read; null = unreadable (down, timed out, unknown id). */
const readLsSwap = (id: string) => lsFetch<{ swap: LsSwapView }>(`/swaps/${encodeURIComponent(id)}`).then((d) => d.swap ?? null).catch(() => null);

/** Where the order's money sits relative to its Layerswap legs (lsHolding), from keyless Layerswap reads and the
 *  USDG on its buy box and the user's home box. */
async function lsHoldingOf(o: RouteBOrder): Promise<LsHolding> {
  const pc = rh();
  const bal = (who: Address) => pc.readContract({ address: USDG, abi: erc20ReadAbi, functionName: "balanceOf", args: [who] });
  let rescueId = o.lsRescue?.swapId;
  if (o.lsRescue && rescueId === undefined && o.lsRescue.lsId) rescueId = (await kvLoad<LsRescueOffer | null>(lsrKey(o.lsRescue.lsId), null))?.swapId ?? null;
  const [boxUsdg, homeUsdg, swap, rescueSwap] = await Promise.all([
    o.side === "buy" ? bal(o.box) : 0n,
    bal(o.homeBox),
    o.lsRescue ? null : readLsSwap(o.ls.id),
    rescueId ? readLsSwap(rescueId) : null,
  ]).catch(() => { throw bad("Couldn't read the stock chain: try again shortly.", 503); });
  return lsHolding({
    side: o.side, state: o.state, txs: o.txs, box: o.box, homeBox: o.homeBox, boxUsdg, homeUsdg, dust: SWEEP_MIN, swapId: o.ls.id, swap,
    ...(o.lsRescue ? { rescue: { swapId: rescueId ?? null, swap: rescueSwap, tx: o.lsRescue.tx } } : {}),
  });
}

/** Creates (keyless, so the page can read it back) and checks the Layerswap rescue's own swap: Robinhood USDG ->
 *  Starknet USDC, destination the user, refunds to the home box, through the Depository the route pins, for the buy
 *  box's whole USDG. A Layerswap failure here creates or sends nothing. */
async function lsRescueSwap(c: RouteBConfig, o: RouteBOrder, amount6: bigint, seq: bigint, runsAfter: bigint, nowS: bigint) {
  const down = (e: unknown): never => {
    if ((e as { status?: number }).status === 503) throw bad(LS_DOWN_NOTE, 503);
    throw e;
  };
  const [lim, dstate, cap] = await Promise.all([
    lsLimits("out").catch(down),
    depositoryState(c),
    rh().readContract({ address: c.route, abi: routeAbi, functionName: "maxLsDeposit" }).catch(() => { throw bad("Couldn't read the stock route: try again shortly.", 503); }),
  ]);
  if (dstate.paused) throw bad("Layerswap has paused deposits: use the pay rescue, or try again later.", 503);
  const lp = lsLimitProblem(amount6, lim, "rescue");
  if (lp) throw bad(lp, 409);
  if (amount6 > cap) throw bad(`Too large for one Layerswap rescue: the route deposits at most $${(Number(cap) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} at a time. Use the pay rescue.`, 409);
  // audit L4: one rescue swap per box while it still fits (the same amount rule and expiry room checkLsRescueSwap
  // applies), so asking again makes no second Layerswap swap. The browser re-checks whichever swap it is given.
  const prev = await kvLoad<LsRescueKept | null>(lsrBoxKey(o.box), null);
  if (prev && LS_SWAP_ID.test(prev.swapId)) {
    const amount = BigInt(prev.amount), exp = BigInt(prev.lsExpiry);
    if (amount <= amount6 && amount * 10_000n >= amount6 * 9_990n && amount <= cap && exp >= runsAfter + BigInt(LS_RESCUE_MARGIN_S) && dstate.receivers.some((x) => x.toLowerCase() === prev.receiver.toLowerCase())) {
      return { swapId: prev.swapId, lsId: prev.lsId, receiver: prev.receiver, amount, lsExpiry: exp, unchecked: prev.unchecked, receive6: prev.receive6, minReceive6: prev.minReceive6 };
    }
  }
  const d = await lsFetch<LsCreated>("/swaps", { method: "POST", body: JSON.stringify({
    source_network: LS_NETWORK.robinhood, source_token: "USDG", destination_network: LS_NETWORK.starknet, destination_token: "USDC", amount: dec6(amount6),
    destination_address: o.snUser, refund_address: o.homeBox, use_depository: true, reference_id: `${o.snUser}:rescue:${seq}`, refuel: false,
  }) }).catch(down);
  const dep = (d.deposit_actions ?? []).find((x) => x.step === "deposit" || x.type === "transfer");
  if (!dep) throw bad("Layerswap returned no deposit for the rescue: nothing was sent.", 503);
  const chk = checkLsRescueSwap(d.swap, dep, { snUser: o.snUser, homeBox: o.homeBox, lsDepository: c.lsDepository, receivers: dstate.receivers, balance: amount6, cap, runsAfter, nowS });
  if (chk.problems.length || !chk.args) throw bad(`Layerswap's rescue swap didn't check out (${chk.problems.join(", ")}): nothing was sent.`, 502);
  const made = {
    swapId: d.swap.id, lsId: chk.args.id, receiver: chk.args.receiver, amount: chk.args.amount, lsExpiry: chk.lsExpiry, unchecked: chk.unchecked,
    receive6: d.quote ? to6(d.quote.receive_amount).toString() : null, minReceive6: d.quote ? to6(d.quote.min_receive_amount).toString() : null,
  };
  const kept: LsRescueKept = { ...made, amount: made.amount.toString(), lsExpiry: made.lsExpiry.toString() };
  await kvSave(lsrBoxKey(o.box), kept, LS_EXPIRY_S).catch(() => {}); // not kept = the next ask makes a new one
  return made;
}
/** The last rescue swap made for a box (audit L4), kept until Layerswap's own expiry of it. */
interface LsRescueKept { swapId: string; lsId: Hex; receiver: Address; amount: string; lsExpiry: string; unchecked: string[]; receive6: string | null; minReceive6: string | null }
const lsrBoxKey = (box: string) => `snb:lsr:box:${box.toLowerCase()}`;

/** GET /rescue/:hash?action=pay&payTo=0x..[&seq=] | ?action=layerswap[&seq=]: the user's own rescue request (design
 *  §5.7) as EXACTLY ONE Starknet call (rescueCalls): mailbox.dispatch(Robinhood, route, body, fee 0, Some(empty),
 *  Some(ZeroFeeHook)). RhStockRoute.handle accepts it only from the order's own Starknet account, at ANY time
 *  (STOCK_ROUTE_B_DEPLOY.md §8 item 11); while pending it freezes the box (fills, refunds, returns, sweeps revert
 *  RescuePending; the keeper skips it), and anyone may execute it once the order has expired AND RESCUE_DELAY has
 *  passed, unless the guardian vetoes (that unfreezes). Offered: after the order's deadline, or before it when the
 *  Robinhood -> Starknet lane looks dead (rescueOpen + rhToSnLane). seq = max(rescueSeq(box) + 1, unix ms) unless the
 *  page sends its own (validated); the page must build its body with the returned seq and refuses anything else.
 *  - pay (PAY_TO_EVM): the box pays every token it holds to the Robinhood Chain address the user names.
 *  - layerswap (LAYERSWAP): only for USDG on the buy box (lsHolding "box"). The server creates the user's own
 *    Layerswap swap (Robinhood USDG -> Starknet USDC, destination the user, refunds to their home box) and checks it
 *    (checkLsRescueSwap); the box deposits lsAmount into the Depository the route pins, for a receiver on its on-chain
 *    whitelist, once, before lsExpiry (= swap created + 5 h). Wherever else the money is, nothing is offered: 409 (503
 *    when Layerswap can't be read) with `holding` = where it is, in plain words, plus the swap id and Layerswap's support
 *    path when Layerswap holds it (no contract can move that), or the refund already made (no double rescue). */
export async function stockRouteBRescue(hash: string, q: { action?: string | null; payTo?: string | null; seq?: string | null }, now = Date.now()) {
  const c = deployed();
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw bad("Send the order hash.");
  const action = q.action;
  if (action !== "pay" && action !== "layerswap") throw bad("Send action=pay (pays an EVM address you name) or action=layerswap (sends the buy box's USDG to your Starknet wallet as USDC through Layerswap).");
  const payTo = String(q.payTo ?? "");
  if (action === "pay" && (!/^0x[0-9a-fA-F]{40}$/.test(payTo) || /^0x0{40}$/i.test(payTo))) throw bad("Enter the EVM address to pay.");
  if (q.seq != null && q.seq !== "" && !/^\d{1,20}$/.test(q.seq)) throw bad("seq must be a whole number.");
  const o = await loadRouteBOrder(hash);
  if (!o) throw bad("No such order.", 404);
  // an instant buy's box belongs to its vault: STARKPad settles it (the buyer already holds the instant token)
  if (o.instant) throw bad("This is an instant buy: STARKPad settles it, so it has no rescue of its own.", 409);
  const nowS = BigInt(Math.floor(now / 1000));
  let kind: number, order: BuyOrder | SellOrder, box: Address, deadline: bigint, lsExpiry: bigint | undefined;
  if (o.side === "buy") {
    const b = buyFromWire(o.buy!);
    [kind, order, box, deadline] = [KIND_BUY, b, buyBoxOf(c, b), b.deadline];
  } else {
    const x = sellFromWire(o.sell!);
    [kind, order, box, deadline, lsExpiry] = [KIND_SELL, x, sellBoxOf(c, x), x.deadline, x.lsExpiry];
  }
  if (box.toLowerCase() !== o.box.toLowerCase()) throw bad("The saved order doesn't match its box.", 500);
  // Layerswap: only the buy box's USDG can go (the route pins the Depository and its receivers); anywhere else the
  // money is, the answer says where, with nothing to sign
  let holding: LsHolding | null = null;
  if (action === "layerswap") {
    holding = await lsHoldingOf(o);
    if (holding.where !== "box") throw bad(lsHoldingNote(holding), holding.where === "unknown" ? 503 : 409, { holding: lsHoldingWire(holding) });
  }
  const pc = rh();
  // the delay depends on the action (audit 2026-12-11 L-1): a rescue that pays an EVM address waits RESCUE_DELAY_EVM
  // (12 h in the kit), a Layerswap one RESCUE_DELAY (2 h). A request already on the box carries its own notBefore.
  const [current, pending, times, onBox] = await Promise.all([
    pc.readContract({ address: c.route, abi: routeAbi, functionName: "rescueSeq", args: [box] }),
    pc.readContract({ address: c.route, abi: routeAbi, functionName: "rescuePending", args: [box] }),
    routeTimes(c),
    pc.readContract({ address: c.route, abi: routeAbi, functionName: "rescueOf", args: [box] }),
  ]).catch(() => { throw bad("Couldn't read the stock route: try again shortly.", 503); });
  const delayS = rescueDelayFor(action, times);
  const expired = nowS > deadline || (lsExpiry !== undefined && nowS > lsExpiry);
  const lane = expired ? null : await routeBLaneStatus(now).catch(() => null);
  const gate = rescueOpen({ side: o.side, state: o.state, txs: o.txs, deadline, lsExpiry, nowS, delayS: BigInt(delayS), lane });
  if (!gate.open) throw bad(gate.problem, 409);
  const r = rescueSeqFor(current, now, q.seq ? BigInt(q.seq) : null);
  if (!r.seq) throw bad(r.problem ?? "Bad rescue number.");
  let body: Hex;
  let ls: Awaited<ReturnType<typeof lsRescueSwap>> | null = null;
  if (holding?.where === "box") {
    ls = await lsRescueSwap(c, o, holding.amount6, r.seq, gate.runsAfter, nowS);
    body = rescueBody({ kind, order, action: ACTION_LAYERSWAP, lsId: ls.lsId, lsReceiver: ls.receiver, lsAmount: ls.amount, lsExpiry: ls.lsExpiry, seq: r.seq });
  } else body = rescueBody({ kind, order, action: ACTION_PAY_TO_EVM, payTo: payTo as Address, seq: r.seq });
  const W = STARKNET_WARP.mainnet;
  let calls: SnCall[];
  try {
    calls = rescueCalls({ mailbox: W.mailbox, route: c.route, body, zeroFeeHook: c.zeroFeeHook });
  } catch (e) {
    throw bad((e as Error).message, 503);
  }
  const fee = await rescueFee(W.mailbox, c.route, body, c.zeroFeeHook);
  if (fee !== 0n) throw bad("The zero-fee hook quoted a Hyperlane fee: rescues are off until that's fixed.", 503);
  if (ls) {
    const rec: LsRescueOffer = { swapId: ls.swapId, hash: o.hash, box, amount6: ls.amount.toString(), lsExpiry: ls.lsExpiry.toString(), at: now };
    await kvSave(lsrKey(ls.lsId), rec, TTL);
  }
  return {
    hash: o.hash, side: o.side, box, action, ...(action === "pay" ? { payTo } : {}), seq: r.seq.toString(), fee: fee.toString(), calls,
    // why it's open now; the earliest unix second it can execute; a request already pending is replaced by this one
    why: gate.why, runsAfter: gate.runsAfter.toString(), delayS: delayS.toString(), pending, ...(lane ? { lane } : {}),
    // the request already on the box (this one replaces it): when the CHAIN says it can run (rescueOf(box).notBefore)
    ...(pending && onBox[7] > 0n ? { pendingNotBefore: onBox[7].toString(), pendingAction: Number(onBox[1]) } : {}),
    ...(ls && holding ? {
      layerswap: {
        swapId: ls.swapId, lsId: ls.lsId, lsReceiver: ls.receiver, lsAmount: ls.amount.toString(), lsExpiry: ls.lsExpiry.toString(),
        // handle() needs lsExpiry >= delivery + RESCUE_DELAY: send it (and let it land) before this unix second
        sendBy: (ls.lsExpiry - BigInt(delayS) - 600n).toString(),
        depository: c.lsDepository, receive6: ls.receive6, minReceive6: ls.minReceive6, unchecked: ls.unchecked, holding: lsHoldingWire(holding),
      },
      risks: [LS_REFUND_RISK],
    } : {}),
  };
}

// ───────────────────────────── hints (audit H1, H2) ─────────────────────────────
//
// POST submitted {hash, snTx} is unauthenticated, so what it carries decides NOTHING: it is kept as a candidate (newest
// first, at most HINTS_MAX) in a row of its own, added with the store's compare-and-set, so a keeper pass running at
// that moment can neither swallow it nor overwrite it (it used to share the pass's single-flight key and the order
// row). The keeper then reads each candidate on Starknet: only a transaction whose receipt holds THIS order's own
// dispatch (a sale) or payment (a buy) is taken; a reverted or foreign one is dropped and changes no state. A sale's
// burn is also found on chain with no hint at all (findBurn).
export interface SnHint { tx: string; at: number }
const sameTx = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
/** `tx` added as the newest candidate; a repeat keeps its first time; never more than HINTS_MAX. Pure. */
export function mergeHints(cur: readonly SnHint[], tx: string, now: number): SnHint[] {
  if (cur.some((h) => sameTx(h.tx, tx))) return [...cur];
  return [{ tx, at: now }, ...cur].slice(0, HINTS_MAX);
}
const hkey = (h: string) => `snb:hint:${h.toLowerCase()}`;

/** Where orders, hints and leases live (the shared store; tests: memory shared by two "processes"). */
export interface RouteBStore {
  load(h: string): Promise<RouteBOrder | null>;
  /** The order as the store holds it now, past this process's read cache (audit M5). */
  fresh(h: string): Promise<RouteBOrder | null>;
  save(o: RouteBOrder): Promise<void>;
  hints(h: string): Promise<SnHint[]>;
  addHint(h: string, tx: string, now: number): Promise<void>;
  /** Forget candidates the keeper took into the order; `final`: let the row lapse. */
  dropHints(h: string, txs: readonly string[], final: boolean): Promise<void>;
  lease: LeaseOpts;
}
const kvRouteBStore: RouteBStore = {
  load: loadRouteBOrder,
  fresh: (h) => kvMutate<RouteBOrder | null, RouteBOrder | null>(okey(h), () => null, (cur) => ({ result: cur })),
  save: saveOrder,
  hints: (h) => kvLoad<SnHint[]>(hkey(h), []),
  addHint: (h, tx, now) => kvMutate<SnHint[], void>(hkey(h), () => [], (cur) => ({ next: mergeHints(cur, tx, now), result: undefined })),
  dropHints: async (h, txs, final) => {
    await kvMutate<SnHint[], void>(hkey(h), () => [], (cur) => {
      const next = cur.filter((x) => !txs.some((t) => sameTx(t, x.tx)));
      return next.length === cur.length ? { result: undefined } : { next, result: undefined };
    });
    if (final) await kvSave(hkey(h), [], 3_600);
  },
  lease: {},
};
/** A sale that ended unsigned can still be woken by its own late burn (found from a hint): see stepSell. */
const reopenable = (o: RouteBOrder) => o.side === "sell" && o.state === "abandoned" && !o.burnTx;
const steppable = (o: RouteBOrder, now = Date.now()) => !FINAL_STATES.has(o.state) || (reopenable(o) && !!o.hints?.length) || watchedAfterEnd(o, now);

/** Keeps the hint; never touches the order (its own key, its own row). */
export async function recordRouteBHint(h: string, tx: string, store: RouteBStore = kvRouteBStore, now = Date.now()) {
  const o = await store.load(h);
  if (!o) throw bad("No such order.", 404);
  if (!FINAL_STATES.has(o.state) || reopenable(o)) await store.addHint(h, tx, now);
  return o;
}
/** POST submitted {hash, snTx}: the page's hint that the wallet sent it. Advisory only (see above). */
export async function stockRouteBSubmitted(body: unknown) {
  need();
  const b = (body ?? {}) as Record<string, unknown>;
  const h = String(b.hash ?? ""), tx = String(b.snTx ?? "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(h) || !/^0x[0-9a-fA-F]{1,64}$/.test(tx)) throw bad("Send hash and snTx.");
  return once(`snb:sub:${h.toLowerCase()}:${BigInt(tx).toString(16)}`, async () => ({ ...routeBView(await recordRouteBHint(h, tx)), hinted: true }));
}
export async function stockRouteBOrder(h: string) {
  if (!stockRouteBEnabled() || !stockRouteBConfig()) throw bad("Not found.", 404);
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw bad("Send an order hash.");
  const o = await kvLoad<RouteBOrder | null>(okey(h), null, { maxAgeMs: ORDER_VIEW_MAX_AGE_MS });
  if (!o) throw bad("No such order.", 404);
  return o;
}
/** Speed S3: the page's order read (it polls every second) reuses this process's copy at most this long; the store's
 *  usual 3 s cache made every step, "Delivered" included, show up to 3 s after the keeper saved it. */
export const ORDER_VIEW_MAX_AGE_MS = 400;

// ───────────────────────────── the keeper (one seam: tests drive it on a mocked chain) ─────────────────────────────

export type { RelayView };
export interface RouteBIo {
  now(): number;
  head(): Promise<bigint>;
  /** null = the box has no code yet (counterfactual). */
  boxState(box: Address): Promise<number | null>;
  balance(token: Address, who: Address): Promise<bigint>;
  /** lsId / amount: a RescuedToLayerswap's deposit (the Layerswap sequence id and the USDG it deposited). */
  boxLogs(box: Address, from: bigint, to: bigint): Promise<{ name: string; tx: Hex; block: bigint; messageId?: Hex; lsId?: Hex; amount?: bigint }[]>;
  hypFee(router: Address): Promise<bigint>;
  /** A box action through RhStockRoute. `nonce` given = replace that pending send (same nonce, higher fee). */
  send(fn: RouteBFn, args: readonly unknown[], value: bigint, nonce?: number): Promise<{ hash: Hex; nonce: number }>;
  receipt(hash: Hex, waitMs: number): Promise<"success" | "reverted" | null>;
  kyber(tokenIn: Address, tokenOut: Address, amountIn: bigint, box: Address): Promise<{ data: Hex; out: bigint }>;
  lsSwap(id: string): Promise<LsSwapView | null>;
  snReceipt(tx: string): Promise<"success" | "reverted" | null>;
  /** A Starknet transaction as the chain has it: null = not there (yet), reverted, or executed with its events.
   *  Throws when the node can't say. */
  snTx(tx: string): Promise<{ status: "success"; events: SnEvent[] } | { status: "reverted" } | null>;
  /** The Starknet mailbox's dispatches from block `from` on, searched for this sale's burn (no hint needed): its
   *  transaction, the block to go on from, and whether the search reached the chain's head. */
  snBurnScan(e: SnBurnExpect, from: number): Promise<{ tx: string | null; next: number; done: boolean }>;
  /** The keeper account's next nonce as mined (null = unknown): a pending send below it can never land. */
  nonce(): Promise<number | null>;
  /** Start (once) or read the Robinhood -> Starknet self-relay of `rhTx`'s messages; never blocks on signatures. */
  relayToStarknet(rhTx: Hex): RelayView;
  /** Start (once) or read the Starknet -> Robinhood self-relay of the user's burn into `box`. */
  relayToRobinhood(snTx: string, expect: ReleaseExpect): RelayView;
  /** RhStockRoute.feeBps(): the platform fee now (bps). Throws when the chain can't say (then nothing is filled). */
  feeBps(): Promise<number>;
  /** Audit round 2 M-9: when the current fee `bps` was first seen (null = unknown). Optional: absent = unknown. */
  feeSince?(bps: number): Promise<number | null>;
  /** RhStockRoute.homeNotice(box, token): since 0 = no public notice on record for that home box and token. */
  homeNotice(box: Address, token: Address): Promise<{ since: bigint; amount: bigint }>;
  /** Audit M-2 (a): may the keeper pay for one more late exit of this account today (takeLateExit)? Counts it. */
  lateExit(snUser: string): Promise<boolean>;
  /** Audit round 2 M-6: may this account have one more LIVE sale announcement today (ANNOUNCE_PER_DAY)? Counts it.
   *  Optional (absent = allowed). */
  announceMeter?(snUser: string): Promise<boolean>;
  /** Audit round 3 R3-2: may `router` have one more live announcement of `amount` this hour (live ones in the last
   *  hour add up to at most ANNOUNCE_RESERVES_PER_HOUR x its sale reserve)? Counts it. Optional (absent = allowed). */
  announceRouterMeter?(router: Address, amount: bigint): Promise<boolean>;
  /** Audit round 3 R3-2: the config names a keeper relay AND this process's keeper key is its operator. */
  relayReady?(): boolean;
  /** RhStockRoute.rescuePending(box): true = a rescue request froze the box (every box action reverts RescuePending). */
  rescuePending(box: Address): Promise<boolean>;
  /** RhStockRoute.rescueOf(box): notBefore 0 = no request (or a Layerswap rescue that ran: the record is deleted). */
  rescueOf(box: Address): Promise<{ action: number; lsExpiry: bigint; notBefore: bigint; vetoed: boolean }>;
  /** The route's RescueExecuted(box) logs in [from, to]: anyone's executeRescue of this box, empty or not (action 1 =
   *  paid an EVM address, 2 = deposited into a Layerswap swap). */
  rescueLogs(box: Address, from: bigint, to: bigint): Promise<{ tx: Hex; block: bigint; action: number }[]>;
  /** The swap GET /rescue?action=layerswap created for this Layerswap deposit id; null = none on record. */
  lsRescueSwapId(lsId: Hex): Promise<string | null>;
  /** Starknet audit H1: are enough of the lane's pinned validators signing right now (lib/starknet/stockRouteBSafety.ts)?
   *  Asked before EVERY send that dispatches a Hyperlane message; not ok, or a throw, holds the send. */
  laneFresh(lane: LaneId, o?: { fresh?: boolean; atLeast?: number | null }): Promise<LaneView>;
  /** Audit round 2 M-4: the tree index our last dispatching send's message may have (it must be signed before the
   *  next is sent). Optional: absent = kept in this process only. */
  outstanding?: { get(): Promise<number | null>; set(index: number | null): Promise<void> };
  /** Web audit M7: the route's own price (its USDG and token amounts) against the market's, before a buy or a sale. */
  priceGate(p: { ticker: string; token: Address; decimals: number; usdg: bigint; tokens: bigint }): Promise<Pick<PriceVerdict, "ok" | "note">>;
}
/** Every box action that dispatches a Robinhood -> Starknet message (the stock, a refund, a return, a sweep, a flush).
 *  openAndSell is not here: the sale itself leaves through Layerswap, and its optional surplus message is simply not
 *  paid for while the lane is held (stepSell sends value 0; RhSellBox.sell then leaves the surplus for sweepSell).
 *  executeRescue dispatches nothing. The self-relays (stockRouteBRelay.ts) only ever deliver a message that already
 *  carries its validator signatures, so they need no gate. */
export const DISPATCHES: ReadonlySet<RouteBFn> = new Set(["openAndBuy", "refundBuy", "returnSell", "sweepBuy", "sweepSell", "flushHome"]);
/** The keeper worker's kill switch (lib/server/starknet/stockRouteBWorker.ts sets it from the store row, the env flag
 *  and the kill file it reads every pass): while it answers a reason, `fire` sends nothing at all. */
let halted: () => string | null = () => null;
export const setRouteBHalt = (fn: (() => string | null) | null) => { halted = fn ?? (() => null); };
/** Audit round 2 M-4: one dispatching send at a time per io (process), and where our last message sits in the tree. */
const dispatchChains = new WeakMap<RouteBIo, Promise<void>>();
async function dispatchLock(io: RouteBIo): Promise<() => void> {
  const prev = dispatchChains.get(io) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => { release = r; });
  dispatchChains.set(io, prev.then(() => next));
  await prev;
  let done = false;
  return () => { if (!done) { done = true; release(); } };
}
const outstandingMem = new WeakMap<RouteBIo, number | null>();
const outstandingOf = (io: RouteBIo) => io.outstanding ?? { get: async () => outstandingMem.get(io) ?? null, set: async (i: number | null) => { outstandingMem.set(io, i); } };
/** The lane's verdict for this pass; an unreadable one is a hold (fail closed). */
async function laneOf(io: RouteBIo, lane: LaneId, o?: { fresh?: boolean; atLeast?: number | null }): Promise<LaneView> {
  try { return await (o ? io.laneFresh(lane, o) : io.laneFresh(lane)); } catch { return { lane, ok: false, signed: null, of: 0, need: 0, required: null, count: null, at: io.now(), reason: "read" }; }
}

const routeCache = new Map<string, { amountIn: bigint; data: Hex; out: bigint; at: number; bad?: number }>();
/** The pre-built route when it's for this amount and fresh; else a new build (cached for the next tick). A route that
 *  was benched (benchRoute) is handed back as it is for ROUTE_RETRY_MS: the caller's check fails the same way and
 *  KyberSwap isn't asked again until then (audit M2: an under-floor order rebuilt on every pass). */
async function routeFor(io: RouteBIo, o: RouteBOrder, tokenIn: Address, tokenOut: Address, amountIn: bigint) {
  const hit = routeCache.get(o.hash);
  if (hit && hit.amountIn === amountIn && hit.bad !== undefined && io.now() >= hit.bad && io.now() - hit.bad < ROUTE_RETRY_MS) return hit;
  if (hit && hit.amountIn === amountIn && hit.bad === undefined && io.now() - hit.at <= ROUTE_FRESH_MS) return hit;
  const r = await io.kyber(tokenIn, tokenOut, amountIn, o.box);
  const v = { amountIn, data: r.data, out: r.out, at: io.now() };
  routeCache.set(o.hash, v);
  return v;
}
/** The route didn't pass (its calldata check, or the order's floor): kept as a negative entry, see routeFor. */
function benchRoute(io: RouteBIo, o: RouteBOrder) {
  const hit = routeCache.get(o.hash);
  if (hit && hit.bad === undefined) hit.bad = io.now();
}
const prebuilding = new Set<string>();
export const PREBUILDS_PER_10S = 4;
const prebuilt: number[] = [];
/** Waiting orders keep a fresh route for their expected arrival (design §9: refreshed every 5 s, used on arrival). */
export async function prebuildRoute(io: RouteBIo, o: RouteBOrder): Promise<boolean> {
  if (o.rescuePending) return false; // a frozen box can't fill: no Kyber builds until a veto reopens it
  const hit = routeCache.get(o.hash);
  if (hit && io.now() - hit.at < ROUTE_REFRESH_MS) return false;
  if (kyberPausedMs(io.now()) > 0) return false; // KyberSwap asked for a pause (429): no refresh until it ends
  // fills ahead of pre-builds (audits 2026-12-14): with many orders waiting, pre-builds alone could spend KyberSwap's
  // budget (two calls each, per order, every 5 s). At most PREBUILDS_PER_10S across all orders; a fill is never counted.
  const t = io.now();
  while (prebuilt.length && (t - prebuilt[0] >= 10_000 || prebuilt[0] > t)) prebuilt.shift();
  if (prebuilt.length >= PREBUILDS_PER_10S) return false;
  let leg: { tokenIn: Address; tokenOut: Address; amountIn: bigint } | null = null;
  // an order nobody signed ("confirmed", no Starknet tx seen; a hint is unauthenticated and decides nothing) is not pre-built: every quote left open on a
  // page asked KyberSwap twice every 5 s until its deadline, and spent the per-IP budget real orders fill with
  if (o.side === "buy" && (o.state === "confirmed" ? !!o.snTx : ["submitted", "ls_pending"].includes(o.state))) {
    const B = buyFromWire(o.buy!);
    const a = buyAmountIn(BigInt(o.ls.receive6 ?? o.ls.minReceive6 ?? "0"), B);
    if (a) leg = { tokenIn: USDG, tokenOut: B.stock, amountIn: a };
  } else if (o.side === "sell" && o.sell!.token !== USDG && ["submitted", "burned", "held"].includes(o.state)) {
    leg = { tokenIn: o.sell!.token, tokenOut: USDG, amountIn: BigInt(o.sell!.amount) };
  }
  if (!leg) return false;
  prebuilt.push(t);
  const r = await io.kyber(leg.tokenIn, leg.tokenOut, leg.amountIn, o.box).catch(() => null);
  if (!r) return false;
  routeCache.set(o.hash, { amountIn: leg.amountIn, data: r.data, out: r.out, at: io.now() });
  return true;
}
export const dropRoute = (h: string) => routeCache.delete(h);

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160);

/** Receipts of earlier sends: mined ones settle; a stale unmined one is left for `fire` to replace (same nonce). */
async function settle(io: RouteBIo, o: RouteBOrder) {
  for (const [k, p] of Object.entries(o.pending ?? {})) {
    const r = await io.receipt(p.hash, 0).catch(() => null);
    if (r === null) continue;
    delete o.pending![k];
    if (r === "success") o.txs[k] = p.hash;
    else { o.note = `The ${p.fn} transaction reverted: the next pass reads the chain again.`; if (k === "buy" || k === "sell") dropRoute(o.hash); }
  }
  // audit round 2 M-8: a replaced or "dead nonce" send may still be the one that was mined: its hash is kept and read
  for (const d of [...(o.dropped ?? [])]) {
    const r = await io.receipt(d.hash, 0).catch(() => null);
    if (r === "success" && !o.txs[d.key]) o.txs[d.key] = d.hash;
    if (r !== null || io.now() - d.at > DROPPED_KEEP_MS) o.dropped = o.dropped!.filter((x) => x !== d);
  }
  if (!o.dropped?.length) o.dropped = undefined;
  // a sweep or flush whose every hash is lost: its own event on the box names the transaction (relayed from there)
  const lost = o.dropped?.find((d) => (d.fn === "sweepBuy" || d.fn === "sweepSell" || d.fn === "flushHome") && !o.txs[d.key]);
  if (lost) {
    const box = lost.fn === "flushHome" ? o.homeBox : o.box, name = lost.fn === "flushHome" ? "Flushed" : "Swept";
    const head = await io.head().catch(() => null);
    if (head !== null) {
      const from = o.lostScan ? BigInt(o.lostScan) + 1n : o.fromBlock ? BigInt(o.fromBlock) : head > 200_000n ? head - 200_000n : 0n;
      const to = from + LOG_STEP - 1n > head ? head : from + LOG_STEP - 1n;
      const hit = from <= head ? (await io.boxLogs(box, from, to).catch(() => [])).find((l) => l.name === name) : undefined;
      if (hit) { o.txs[lost.key] = hit.tx; o.dropped = o.dropped!.filter((x) => x.key !== lost.key); if (!o.dropped.length) o.dropped = undefined; }
      else if (from <= head) o.lostScan = to.toString();
    }
  }
}
/** M-8: how long a dropped hash is still read (a replaced transaction is mined or gone well within this). */
const DROPPED_KEEP_MS = 24 * 3_600_000;
/** M-8: the store save of the order in the pass that holds its lease (runRouteBTick), used right after a send. */
const persisters = new WeakMap<RouteBOrder, (o: RouteBOrder) => Promise<void>>();
const keepDropped = (o: RouteBOrder, key: string, p: { hash: Hex; fn: RouteBFn }, now: number) => {
  o.dropped = [...(o.dropped ?? []).filter((x) => x.hash !== p.hash), { key, hash: p.hash, fn: p.fn, at: now }].slice(-8);
};
/** A pending rescue freezes the box (STOCK_ROUTE_B_DEPLOY.md §8 item 11): read once per step per box, before any send;
 *  an unreadable state counts as frozen for this pass (a send would only risk a RescuePending revert). */
const pauseSeen = new WeakMap<RouteBOrder, Map<string, boolean>>();
/** rescuePending(box), memoised for this pass; null = unreadable. */
async function readPause(io: RouteBIo, o: RouteBOrder, box: Address): Promise<boolean | null> {
  let m = pauseSeen.get(o);
  if (!m) pauseSeen.set(o, (m = new Map()));
  const k = box.toLowerCase();
  if (!m.has(k)) {
    try { m.set(k, await io.rescuePending(box)); } catch (e) { o.note = `Can't read the box's rescue state (${short(e)}): retrying.`; return null; }
  }
  const p = m.get(k)!;
  if (p) { o.rescuePending = true; o.note = RESCUE_PAUSE_NOTE; } else if (k === o.box.toLowerCase()) o.rescuePending = undefined;
  return p;
}
const freshPause = (o: RouteBOrder) => pauseSeen.get(o)?.get(o.box.toLowerCase()) === true;
export const RESCUE_PAUSE_NOTE = "A rescue request is pending for this order: the keeper leaves its box alone. It runs after the deadline plus the rescue delay; if the guardian vetoes it, the order carries on.";
const paused = async (io: RouteBIo, o: RouteBOrder, box: Address) => (await readPause(io, o, box)) !== false;

/** A send error that says the nonce is spent, and one that says the first send is still in the pool. */
const NONCE_SPENT = /nonce (is )?too low|nonce has already been used|already used/i;
const STILL_POOLED = /already known|replacement (transaction )?underpriced|known transaction/i;
/** One box action: never while an earlier send of it may still land; a stale send is replaced at its own nonce, but
 *  only while that nonce can still land (audit M4). Once the account's mined nonce is past it the slot went to another
 *  transaction: a mined send of ours settles from its receipt; with none, the old send is dead, its record is dropped
 *  and the action is sent afresh at the account's next nonce (it used to be retried at the dead nonce forever). */
async function fire(io: RouteBIo, o: RouteBOrder, key: string, fn: RouteBFn, args: readonly unknown[], value: bigint): Promise<"success" | "reverted" | "pending" | "failed" | "paused" | "held"> {
  const p = o.pending?.[key];
  if (p && io.now() - p.at < PENDING_STALE_MS) return "pending";
  // executeRescue is what a pending rescue waits for; every other action reverts RescuePending while one is pending
  if (fn !== "executeRescue" && (await paused(io, o, fn === "flushHome" || fn === "noteHome" ? o.homeBox : o.box))) return "paused";
  let nonce = p?.nonce;
  if (p) {
    const mined = await io.nonce().catch(() => null);
    if (mined !== null && mined > p.nonce) {
      const r = await io.receipt(p.hash, 0).catch(() => null);
      delete o.pending![key];
      if (r !== null) {
        if (r === "success") o.txs[key] = p.hash;
        else { o.note = `The ${p.fn} transaction reverted: the next pass reads the chain again.`; if (key === "buy" || key === "sell") dropRoute(o.hash); }
        return r;
      }
      keepDropped(o, key, p, io.now()); // M-8: the nonce moved on without this hash's receipt (yet): kept and read
      nonce = undefined;
    }
  }
  // (an earlier send that was mined is settled above; from here on a transaction would be sent or re-sent)
  if (halted()) { o.note = "STARKPad's keeper is stopped for a safety check: nothing is sent. A rescue stays open to you."; return "held"; }
  // Starknet audit H1: nothing that dispatches into the Robinhood -> Starknet lane is sent (or re-sent) while fewer
  // than 3 of its 4 pinned validators are signing: the value stays where a rescue can still reach it
  // Audit round 2 M-4: dispatching sends go one at a time in this process, each on a lane read past the cache, and
  // only once the validators signed our previous message's index (at most one of ours unsigned in a dead lane)
  let unlock: (() => void) | null = null, laneCount: number | null = null;
  if (DISPATCHES.has(fn)) {
    unlock = await dispatchLock(io);
    const out = await outstandingOf(io).get().catch(() => null);
    const lane = await laneOf(io, "rhsn", { fresh: true, atLeast: out });
    if (!lane.ok) { unlock(); o.note = laneHoldNote(lane); return "held"; }
    laneCount = lane.count;
  }
  let sent: { hash: Hex; nonce: number };
  try {
    sent = await io.send(fn, args, value, nonce);
    // our message lands at the tree index `count` (or later): the next dispatching send waits for its signatures
    if (unlock && laneCount !== null) await outstandingOf(io).set(laneCount).catch(() => {});
  } catch (e) {
    unlock?.();
    if (p && nonce !== undefined && NONCE_SPENT.test(short(e))) {
      // the chain says that nonce is gone: never retry it (the next pass settles a mined send, or sends afresh).
      // M-8: the hash is kept: it may be the one that was mined
      keepDropped(o, key, p, io.now());
      delete o.pending![key];
      o.note = `The earlier ${fn} send was dropped: sending it again.`;
      return "failed";
    }
    if (p && nonce !== undefined && STILL_POOLED.test(short(e))) { p.at = io.now(); return "pending"; }
    // a revert the contract names is shown in plain words (routeErrorWords), not as a selector
    o.note = `Can't ${fn} yet (${routeRevertWords(e) ?? short(e)}): retrying.`;
    return "failed";
  }
  unlock?.();
  if (p && p.hash !== sent.hash) keepDropped(o, key, p, io.now()); // M-8: a replacement: the first may still be mined
  (o.pending ??= {})[key] = { hash: sent.hash, nonce: sent.nonce, at: io.now(), fn };
  // audit round 2 M-8: saved BEFORE the receipt wait (a crash or stop in the wait can't lose the hash)
  const persist = persisters.get(o);
  if (persist) await persist(o).catch(() => {});
  const r = await io.receipt(sent.hash, RECEIPT_WAIT_MS).catch(() => null);
  if (r === null) return "pending";
  delete o.pending![key];
  if (r === "success") o.txs[key] = sent.hash;
  else { o.note = `The ${fn} transaction reverted: the next pass reads the chain again.`; if (key === "buy" || key === "sell") dropRoute(o.hash); }
  return r;
}
const feeOf = async (io: RouteBIo, router: Address) => {
  const v = ((await io.hypFee(router)) * 11n) / 10n + 1n; // the box refunds the rest
  if (v > HYP_VALUE_MAX) throw new Error("Hyperlane's delivery fee is far above normal: waiting for it to come back down."); // audit L6
  return v;
};

/** Audit H1 (home boxes): a non-keeper may flushHome only what a public notice (noteHome) has covered for EXIT_GRACE.
 *  The keeper flushes at any time and needs none; but while it is HOLDING BACK a flush (the lane's validators are
 *  stale), it puts the balance on notice once, so the user's "anyone can, after 24 hours" clock is already running.
 *  noteHome moves nothing and dispatches nothing, so the lane hold doesn't apply to it; one notice per box and token
 *  (a second reverts NoticePending), so it is sent only when the chain shows none. */
/** Who the order is for ON CHAIN: the buyer, or an instant buy's vault (its box and home box name the vault). */
const chainUser = (o: RouteBOrder) => (o.instant ? snUser32(o.instant.vault) : o.snUser);
async function noteHomeOnce(io: RouteBIo, o: RouteBOrder, token: Address) {
  if (o.txs.homeNote || o.pending?.homeNote) return;
  const n = await io.homeNotice(o.homeBox, token).catch(() => null);
  if (!n || n.since !== 0n) return; // unread, or already on notice (by anyone): nothing to send
  // ROUND2_WEB_FOLLOWUPS item 5: a USDG notice reverts Nothing() under SURPLUS_MIN ($0.50): not sent
  if (token === USDG && (await io.balance(USDG, o.homeBox).catch(() => 0n)) < SWEEP_MIN) return;
  const note = o.note;
  await fire(io, o, "homeNote", "noteHome", [chainUser(o), token], 0n);
  o.note = note; // the held flush's note stays the one the page shows
}
/** A flushHome by the keeper; when the lane hold stops it, the balance is put on public notice instead. */
async function flushHome(io: RouteBIo, c: RouteBConfig, o: RouteBOrder, key: string) {
  const r = await fire(io, o, key, "flushHome", [chainUser(o), USDG], await feeOf(io, c.usdg.router));
  if (r === "held" && !halted()) await noteHomeOnce(io, o, USDG);
  return r;
}
/** Audit M-2 (a): the keeper pays for this order's late exit only inside its account's daily allowance. */
async function latePaid(io: RouteBIo, o: RouteBOrder): Promise<boolean> {
  if (o.lateFree) return true;
  const ok = await io.lateExit(o.snUser).catch(() => false);
  if (ok) o.lateFree = true; else o.note = LATE_EXIT_NOTE;
  return ok;
}

/** The box's own event (and so its transaction), by anyone; scans forward from the confirm block, cursor kept. */
async function boxEvent(io: RouteBIo, o: RouteBOrder, box: Address, names: string[]) {
  const head = await io.head();
  let from = o.scanned ? BigInt(o.scanned) + 1n : o.fromBlock ? BigInt(o.fromBlock) : head > 200_000n ? head - 200_000n : 0n;
  for (let i = 0; i < LOG_MAX_READS && from <= head; i++) {
    const to = from + LOG_STEP - 1n > head ? head : from + LOG_STEP - 1n;
    const hit = (await io.boxLogs(box, from, to)).find((l) => names.includes(l.name));
    if (hit) return hit;
    o.scanned = to.toString();
    from = to + 1n;
  }
  return null;
}

/** Move an order on from what the chain says (stockRouteBTick runs it on the live chain). */
export async function stockRouteBStep(io: RouteBIo, c: RouteBConfig, o: RouteBOrder): Promise<RouteBOrder> {
  o.note = undefined;
  pauseSeen.delete(o);
  await settle(io, o);
  if (o.lsRescue && LEG_STATES.has(o.state)) { await stepLsRescue(io, c, o); return o; }
  if (RESCUE_STATES.has(o.state)) { await stepRescue(io, o); return o; }
  // a box still holding the order's value is polled for a rescue request every RESCUE_POLL_MS (and before every send)
  if (valueAtBox(o) && io.now() - (o.rescuePollAt ?? 0) >= RESCUE_POLL_MS) {
    o.rescuePollAt = io.now();
    if ((await readPause(io, o, o.box)) === true && (await enterRescue(io, o))) return o;
  }
  if (o.side === "buy") await stepBuy(io, c, o);
  else await stepSell(io, c, o);
  if (o.instant) await instantStep(o); // never throws; a no-op outside the minter process
  if (!RESCUE_STATES.has(o.state) && valueAtBox(o) && freshPause(o)) await enterRescue(io, o);
  await lateRescue(io, o);
  return o;
}

// ───────────────────────────── rescues on the timeline ─────────────────────────────
//
// live state (value at the box) --rescuePending--> rescue_requested --notBefore passed and the order expired--> rescue_ready
//   --executeRescue (the keeper's or anyone's: the route's RescueExecuted)--> rescued (final), or for a Layerswap rescue
//   --> rescue_ls (the USDG is in the user's Layerswap swap: stepLsRescue follows it to the end)
// rescue_requested / rescue_ready --veto, or the window lapsed unexecuted--> back to the live state it came from.
// Never stuck: every rescue state is re-read every RESCUE_CHECK_MS and has an exit on each chain outcome; a record that
// vanished without a RescueExecuted (impossible on chain, so an RPC gap) returns the order after RESCUE_GONE_MS; an
// order that sat idle past its end is checked for an execution the keeper missed (lateRescue).
export const RESCUE_POLL_MS = 5_000, RESCUE_CHECK_MS = 10_000, RESCUE_RETRY_MS = 30_000, RESCUE_GONE_MS = 10 * 60_000;
export const LATE_RESCUE_IDLE_MS = 30 * 60_000, LATE_RESCUE_EVERY_MS = 5 * 60_000;

const orderEnd = (o: RouteBOrder): bigint => {
  if (o.side === "buy") return BigInt(o.buy!.deadline);
  const d = BigInt(o.sell!.deadline), e = BigInt(o.sell!.lsExpiry);
  return e < d ? e : d;
};
const lastLive = (o: RouteBOrder): RouteBState =>
  [...o.history].reverse().find((h) => !RESCUE_STATES.has(h.state) && h.state !== "rescued")?.state ?? "confirmed";

/** Logs scanned forward from `cursor` (exclusive) or `start`, LOG_STEP blocks a read, at most LOG_MAX_READS a pass;
 *  `save` keeps the cursor of every range read without a hit. */
async function scanLogs<T>(io: RouteBIo, cursor: string | undefined, start: string | undefined, read: (from: bigint, to: bigint) => Promise<T[]>,
  hit: (l: T) => boolean, save: (to: string) => void): Promise<T | null> {
  const head = await io.head();
  let from = cursor ? BigInt(cursor) + 1n : start ? BigInt(start) : head > 200_000n ? head - 200_000n : 0n;
  for (let i = 0; i < LOG_MAX_READS && from <= head; i++) {
    const to = from + LOG_STEP - 1n > head ? head : from + LOG_STEP - 1n;
    const h = (await read(from, to)).find(hit);
    if (h) return h;
    save(to.toString());
    from = to + 1n;
  }
  return null;
}
/** The route's RescueExecuted for this box, scanned forward from the order's confirm block (own cursor). */
const rescueEvent = (io: RouteBIo, o: RouteBOrder) =>
  scanLogs(io, o.rescueScanned, o.fromBlock, (f, t) => io.rescueLogs(o.box, f, t), () => true, (to) => { o.rescueScanned = to; });

function toRescued(io: RouteBIo, o: RouteBOrder, tx: Hex, action: number, block?: bigint) {
  o.txs.rescue ??= tx;
  o.rescue = undefined;
  o.rescuePending = undefined;
  if (action === ACTION_LAYERSWAP) {
    // the box deposited its USDG into the user's Layerswap swap: not final until Layerswap delivers or refunds
    const from = block ?? (o.rescueScanned ? BigInt(o.rescueScanned) + 1n : BigInt(o.fromBlock ?? "0"));
    o.lsRescue = { tx, from: from.toString(), at: io.now() };
    o.note = LS_RESCUE_SENT;
    legMove(io, o, "rescue_ls", { tx, chain: "robinhood", note: LS_RESCUE_SENT });
    return;
  }
  move(io, o, "rescued", { tx, chain: "robinhood", note: "Rescued: the box paid out as you asked." });
}

/** Enter rescue_requested (from a live state whose value is at the box) once rescueOf confirms a live request. */
async function enterRescue(io: RouteBIo, o: RouteBOrder): Promise<boolean> {
  let st;
  try { st = await io.rescueOf(o.box); } catch (e) { o.note = `Can't read the rescue (${short(e)}): retrying.`; return false; }
  if (st.notBefore === 0n || st.vetoed) return false;
  o.rescue = { before: o.state, notBefore: Number(st.notBefore), action: st.action, at: io.now(), checkedAt: io.now() };
  move(io, o, "rescue_requested", { chain: "robinhood" });
  o.note = RESCUE_PAUSE_NOTE;
  return true;
}

/** Back to the live state it came from (veto, lapsed window): the keeper's normal flow takes over on the next pass. */
function leaveRescue(io: RouteBIo, o: RouteBOrder, note: string) {
  const back = o.rescue?.before ?? lastLive(o);
  o.state = back; // the one backward move: rescue states rank above every live state
  o.history.push({ state: back, at: io.now(), note });
  o.rescue = undefined;
  o.rescuePending = undefined;
  o.rescuePollAt = io.now();
  o.note = note;
}

async function stepRescue(io: RouteBIo, o: RouteBOrder) {
  const r = (o.rescue ??= { before: lastLive(o), notBefore: 0, action: 0, at: io.now() });
  o.rescuePending = true;
  o.note = RESCUE_PAUSE_NOTE;
  if (r.checkedAt !== undefined && io.now() - r.checkedAt < RESCUE_CHECK_MS) return;
  r.checkedAt = io.now();
  const ran = await rescueEvent(io, o).catch(() => undefined);
  if (ran) return toRescued(io, o, ran.tx, ran.action, ran.block);
  let st, pending;
  try { [st, pending] = await Promise.all([io.rescueOf(o.box), io.rescuePending(o.box)]); } catch (e) { o.note = `Can't read the rescue (${short(e)}): retrying.`; return; }
  if (st.vetoed) return leaveRescue(io, o, "The guardian vetoed the rescue request: the order carries on.");
  if (st.notBefore === 0n) {
    // only a Layerswap rescue's execution deletes the record, and it emits RescueExecuted in the same transaction
    r.goneAt ??= io.now();
    if (io.now() - r.goneAt < RESCUE_GONE_MS) { o.note = "Reading the rescue's result."; return; }
    return leaveRescue(io, o, "The rescue record is gone with no result on chain: the order carries on.");
  }
  r.goneAt = undefined;
  if (!pending) return leaveRescue(io, o, "The rescue's window passed without it running: the order carries on.");
  r.notBefore = Number(st.notBefore);
  r.action = st.action;
  const nowS = BigInt(Math.floor(io.now() / 1000));
  if (nowS < st.notBefore || nowS <= orderEnd(o)) return;
  move(io, o, "rescue_ready");
  o.note = "The rescue can run now: sending it.";
  if (r.failedAt !== undefined && io.now() - r.failedAt < RESCUE_RETRY_MS) return;
  const kind = o.side === "buy" ? KIND_BUY : KIND_SELL;
  const order = o.side === "buy" ? buyFromWire(o.buy!) : sellFromWire(o.sell!);
  const x = await fire(io, o, "rescue", "executeRescue", [kind, encodeOrder(kind, order), []], 0n);
  if (x === "success") toRescued(io, o, o.txs.rescue as Hex, r.action);
  else if (x === "failed" || x === "reverted") r.failedAt = io.now();
}

/** An order idle past its end may have been rescued while nobody watched (e.g. a pay-to-EVM rescue whose window
 *  already closed): its box is open and empty, so no other step would ever finish it. */
async function lateRescue(io: RouteBIo, o: RouteBOrder) {
  if (FINAL_STATES.has(o.state) || RESCUE_STATES.has(o.state)) return;
  const last = o.history[o.history.length - 1]?.at ?? o.created;
  if (BigInt(Math.floor(io.now() / 1000)) <= orderEnd(o) || io.now() - last < LATE_RESCUE_IDLE_MS) return;
  if (io.now() - (o.lateRescueAt ?? 0) < LATE_RESCUE_EVERY_MS) return;
  o.lateRescueAt = io.now();
  const ran = await rescueEvent(io, o).catch(() => null);
  if (ran) toRescued(io, o, ran.tx, ran.action, ran.block);
}

// ───────────────────────────── a Layerswap rescue's own leg ─────────────────────────────
//
// rescue_ls: the box's USDG is in the user's Layerswap swap (no contract can move it now). One state until the end:
//   --Layerswap "completed" and its output confirmed on Starknet--> rescued (final)
//   --Layerswap "refunded" (to the home box, the swap's refund address) --flushHome--> delivered on Starknet as S-USDG
//   --> refunded (final)
// While Layerswap holds the money (pending, failed, pending_refund) the order waits at rescue_ls with the swap id and
// Layerswap's support path. Never stuck: every read failure is retried (every LS_RESCUE_CHECK_MS, every
// LS_RESCUE_SLOW_MS after LS_RESCUE_SLOW_AFTER_MS); a deposit STARKPad has no swap on record for ends after
// LS_RESCUE_UNTRACKED_MS (rescued, with the deposit transaction to give Layerswap); a refund that never reaches the home
// box settles after LS_REFUND_SETTLE_MS, and one another order's flush already sent on is followed to Starknet.
export const LS_RESCUE_CHECK_MS = 10_000, LS_RESCUE_SLOW_MS = 10 * 60_000, LS_RESCUE_SLOW_AFTER_MS = 6 * 3_600_000;
export const LS_RESCUE_UNTRACKED_MS = 24 * 3_600_000, LS_REFUND_SETTLE_MS = 10 * 60_000;
export const LS_RESCUE_SENT = "The rescue deposited the box's USDG into your Layerswap swap: USDC is on its way to your Starknet wallet.";
const LEG: readonly RouteBState[] = ["rescue_ls", "refunded"];
const LEG_STATES: ReadonlySet<RouteBState> = new Set(LEG);
/** Forward only along the leg ("rescued" ends it); the rescue states before it rank below. */
function legMove(io: RouteBIo, o: RouteBOrder, s: RouteBState, ev?: MoveEv) {
  const i = LEG.indexOf(o.state), j = s === "rescued" ? LEG.length : LEG.indexOf(s);
  if (j <= i) return;
  enter(io, o, s, ev);
}

async function stepLsRescue(io: RouteBIo, c: RouteBConfig, o: RouteBOrder) {
  const L = o.lsRescue!;
  const say = (note: string) => { L.note = note; o.note = note; };
  o.note = L.note;
  const every = io.now() - L.at > LS_RESCUE_SLOW_AFTER_MS ? LS_RESCUE_SLOW_MS : LS_RESCUE_CHECK_MS;
  if (L.checkedAt !== undefined && io.now() - L.checkedAt < every) return;
  L.checkedAt = io.now();
  // 1. the deposit's Layerswap id: the box's RescuedToLayerswap in the rescue's own transaction
  if (!L.lsId) {
    const hit = await scanLogs(io, L.scanned, L.from, (f, t) => io.boxLogs(o.box, f, t), (l) => l.name === "RescuedToLayerswap" && l.tx.toLowerCase() === L.tx.toLowerCase(),
      (to) => { L.scanned = to; }).catch(() => null);
    if (!hit?.lsId) return say("Finding the rescue's Layerswap deposit on the stock chain.");
    L.lsId = hit.lsId;
    if (hit.amount !== undefined) L.amount = hit.amount.toString();
  }
  // 2. the swap GET /rescue created for that deposit id
  if (L.swapId === undefined) {
    try { L.swapId = await io.lsRescueSwapId(L.lsId); } catch { return say("Reading the rescue's Layerswap swap: retrying."); }
  }
  if (L.swapId === null) {
    if (io.now() - L.at < LS_RESCUE_UNTRACKED_MS) return say(lsHoldingNote({ where: "layerswap", leg: "rescue", swapId: null, status: "-", refundTo: "home_box", tx: L.tx }));
    const note = `The rescue deposited the box's USDG into Layerswap (transaction ${L.tx}), but STARKPad has no Layerswap swap on record for it, so it stopped watching. Contact Layerswap at ${LS_SUPPORT_URL} with that transaction.`;
    say(note);
    return legMove(io, o, "rescued", { note });
  }
  const s = await io.lsSwap(L.swapId).catch(() => null);
  if (!s) return say(`Couldn't reach Layerswap to check swap ${L.swapId}: retrying.`);
  if (L.refundAt === undefined) {
    if (s.status === "completed") {
      const out = s.transactions?.find((t) => t.type === "output")?.transaction_hash;
      if (out && (await io.snReceipt(out).catch(() => null)) === "success") {
        o.txs.rescueOutput = out;
        say("Layerswap delivered the rescue as USDC to your Starknet wallet.");
        return legMove(io, o, "rescued", { tx: out, chain: "starknet", receipt: out, note: o.note });
      }
      return say("Layerswap reports the rescue delivered: confirming it on Starknet.");
    }
    if (s.status !== "refunded") return say(lsHoldingNote({ where: "layerswap", leg: "rescue", swapId: L.swapId, status: s.status ?? "-", refundTo: "home_box", tx: L.tx }));
    // 3. Layerswap refunded it to the home box (S8's path): sent on to Starknet as S-USDG
    L.refundAt = io.now();
    const rtx = s.transactions?.find((t) => t.type === "refund")?.transaction_hash;
    if (rtx) o.txs.rescueRefund = rtx;
  }
  if (!o.txs.rescueFlush) {
    const home = await io.balance(USDG, o.homeBox).catch(() => null);
    if (home === null) return say("Layerswap refunded the rescue to your home box. Reading the box: retrying.");
    if (home >= SWEEP_MIN) {
      const r = await flushHome(io, c, o, "rescueFlush");
      if (r !== "success") {
        return say(r === "paused" ? "Your home box has a rescue request pending: STARKPad leaves it alone until that settles."
          : "Layerswap refunded the rescue to your home box: sending it to your Starknet wallet as S-USDG.");
      }
    } else {
      // the home box is the user's own and shared by their orders: another order's flush may have sent this refund on
      const f = await scanLogs(io, L.homeScanned, L.from, (a, b) => io.boxLogs(o.homeBox, a, b), (l) => l.name === "Flushed", (to) => { L.homeScanned = to; }).catch(() => null);
      if (f) o.txs.rescueFlush = f.tx;
      else if (io.now() - L.refundAt < LS_REFUND_SETTLE_MS) return say("Layerswap refunded the rescue: waiting for it to reach your home box on the stock chain.");
      else {
        const rtx = o.txs.rescueRefund;
        const note = `Layerswap reports swap ${L.swapId} refunded${rtx ? ` (transaction ${rtx})` : ""}, but nothing is in your home box to send on. Contact Layerswap at ${LS_SUPPORT_URL} with the swap id.`;
        say(note);
        return legMove(io, o, "refunded", { note });
      }
    }
  }
  const rc = await deliveredOnStarknet(io, io.relayToStarknet(o.txs.rescueFlush as Hex));
  if (rc) {
    say("Layerswap refunded the rescue to your home box; it reached your Starknet wallet as S-USDG.");
    return legMove(io, o, "refunded", { chain: "starknet", receipt: rc, note: o.note });
  }
  say("Layerswap refunded the rescue to your home box: sending it to your Starknet wallet as S-USDG.");
}

/** A delivery into Starknet counts only with Starknet's word for it: our process transaction's success receipt, or the
 *  mailbox's `delivered` (someone else's process that succeeded). */
async function deliveredOnStarknet(io: RouteBIo, r: RelayView): Promise<string | null> {
  if (!r.delivered) return null;
  if (r.snTx) return (await io.snReceipt(r.snTx).catch(() => null)) === "success" ? r.snTx : null;
  return r.messageIds.length ? `delivered:${r.messageIds.join(",")}` : null;
}

/** Audit L10: a stock taken out of the config while its orders are open (keep it listed with `closed: true` instead). */
const FEE_UNDER_NOTE = (side: "buy" | "sell") => `This order signed a lower STARKPad fee than the current one, so it isn't filled. ${side === "buy" ? "Your dollars are refunded after its deadline." : "Your stock goes back to you after its deadline."}`;
const DELISTED = "This stock is no longer listed on STARKPad, so the keeper can't trade it. Your order's refund or rescue still works.";
const dropHint = (o: RouteBOrder, tx: string) => {
  const left = (o.hints ?? []).filter((x) => !sameTx(x.tx, tx));
  o.hints = left.length ? left : undefined;
};
/** A buy's "Sent from your wallet": only for a candidate whose Starknet receipt shows this account paying this order's
 *  USDC (audit H1). Display only: the buy itself is read off its box and Layerswap's record. */
async function seeBuyPayment(io: RouteBIo, o: RouteBOrder) {
  for (const h of [...(o.hints ?? [])]) {
    let r;
    try { r = await io.snTx(h.tx); } catch { continue; }
    if (r === null) { if (io.now() - h.at > HINT_TTL_MS) dropHint(o, h.tx); continue; }
    dropHint(o, h.tx);
    const paid = o.ls.src === "ETH" ? { usdc: SN_ETH, from: o.snUser, amount6: BigInt(o.ls.wei ?? "0") } : { usdc: SN_USDC, from: o.snUser, amount6: BigInt(o.ls.amount6) };
    if (r.status === "success" && snPaymentSeen(r.events, paid)) {
      o.snTx = h.tx;
      o.hints = undefined;
      move(io, o, "submitted", { tx: h.tx, chain: "starknet" });
      return;
    }
  }
}

/** The ETH path's Layerswap refund is ETH, not USDC: said on the step (and the order note) so the page never claims USDC. */
export const ethRefundNote = (o: Pick<RouteBOrder, "ls" | "note">): { note?: string } => {
  if (o.ls.src !== "ETH") return {};
  (o as RouteBOrder).note = ETH_REFUND_NOTE;
  return { note: ETH_REFUND_NOTE };
};
async function stepBuy(io: RouteBIo, c: RouteBConfig, o: RouteBOrder) {
  const B = buyFromWire(o.buy!), box = o.box, stock = c.stocks[o.ticker];
  const nowS = BigInt(Math.floor(io.now() / 1000));
  if (o.state !== "confirmed") o.hints = undefined;
  else if (o.hints?.length) await seeBuyPayment(io, o);
  // speed S6: the box's state and its USDG balance are read at once (the balance is used only when the box is open)
  const balRead = io.balance(USDG, box);
  balRead.catch(() => {});
  const st = await io.boxState(box);
  if (st === BOX_DONE || st === BOX_UNDONE) {
    const refunded = st === BOX_UNDONE;
    const key = refunded ? "refund" : "buy";
    const ev = o.txs[key] ? { tx: o.txs[key] as Hex } : await boxEvent(io, o, box, [refunded ? "Refunded" : "Bought"]);
    if (!ev) { o.note = "Finding the box's transaction."; return; }
    o.txs[key] ??= ev.tx;
    move(io, o, refunded ? "refunding" : "bought", { tx: ev.tx, chain: "robinhood" });
    const r = io.relayToStarknet(ev.tx);
    move(io, o, refunded ? "refund_relaying" : "relaying");
    const rc = await deliveredOnStarknet(io, r);
    if (rc) {
      if (r.snTx) o.txs[refunded ? "refundDelivery" : "delivery"] = r.snTx;
      move(io, o, refunded ? "refunded" : "delivered", { tx: r.snTx, chain: "starknet", receipt: rc });
    } else if (refunded && r.nothing) {
      // a refund that dispatched nothing (only possible on the pre-2026-12-11 box: the box now reverts Nothing() unless
      // it holds more than the keeper fee): no delivery (and no row)
      move(io, o, "refunded", { note: "Nothing was left to send home after the keeper fee." });
    } else if (r.error) o.note = r.error;
    // a late Layerswap arrival (or the unswapped upside) after the box is final goes home as S-USDG
    // (a USDG sweep pays the caller one more keeper fee and reverts Nothing() at or under it: sweepWorthIt)
    if (!o.pending?.sweep && sweepWorthIt(await io.balance(USDG, box), B.keeperFee)) await fire(io, o, "sweep", "sweepBuy", [B, USDG], await feeOf(io, c.usdg.router));
    if (o.txs.sweep) io.relayToStarknet(o.txs.sweep as Hex); // audit L1: a sweep is a Hyperlane message too
    return;
  }
  const bal = await balRead;
  o.boxBal = String(bal); // the scheduler's dust class (audit round 2 H-2)
  // audit round 2 M-5: an abandoned buy is watched for AFTER_END_WATCH_MS: USDG that lands later and is worth a refund
  // takes it up again (the one move back from an end), and it is refunded below
  if (o.state === "abandoned") {
    if (!(nowS > B.deadline && exitRuns(bal, B.keeperFee) && refundWorthIt(bal, B.keeperFee))) return;
    enter(io, o, "expired", { chain: "robinhood", note: "USDG reached the box after the order had ended: it goes back to you." });
  }
  // audit M6: past the deadline a balance not worth a refund is treated as no arrival (never a keeper-paid refund)
  const dust = bal > 0n && nowS > B.deadline && !refundWorthIt(bal, B.keeperFee);
  if (bal === 0n || dust) {
    const ls = await io.lsSwap(o.ls.id).catch(() => null);
    const s = ls?.status ?? "";
    if (s === "ls_transfer_pending" || s === "completed") move(io, o, "ls_pending", { chain: "layerswap" });
    else if (s === "failed" || s === "pending_refund") move(io, o, "ls_failed", { chain: "layerswap", ...ethRefundNote(o) });
    else if (s === "refunded") {
      const rtx = ls?.transactions?.find((t) => t.type === "refund")?.transaction_hash;
      const ok = rtx && (await io.snReceipt(rtx).catch(() => null)) === "success";
      if (ok) move(io, o, "ls_refunded", { tx: rtx, chain: "starknet", receipt: rtx, ...ethRefundNote(o) });
      else move(io, o, "ls_failed", { chain: "layerswap", ...ethRefundNote(o) });
    } else if ((s === "expired" || s === "cancelled") && nowS > B.deadline) move(io, o, "abandoned", dust ? { note: dustNote(bal, B.keeperFee) } : undefined);
    // audit M1: nobody paid Layerswap by the deadline (plus a grace): the unsigned order ends
    else if (s === "user_transfer_pending" && o.state === "confirmed" && nowS > B.deadline + UNSIGNED_GRACE_S) move(io, o, "abandoned", dust ? { note: dustNote(bal, B.keeperFee) } : undefined);
    // Layerswap is done with it and the box holds only that small balance: nothing is left to do
    else if (dust && s === "completed" && nowS > B.deadline + UNSIGNED_GRACE_S) move(io, o, "abandoned", { note: dustNote(bal, B.keeperFee) });
    // audit round 2 H-2: a box "funded" with dust by anyone (its Layerswap swap never paid, or unreadable) ends past
    // the grace whatever its state, so junk can't stay pending for ever; Layerswap still moving value is waited for,
    // and a later real arrival takes the order up again (watchedAfterEnd)
    else if (dust && nowS > B.deadline + UNSIGNED_GRACE_S && s !== "ls_transfer_pending") move(io, o, "abandoned", { note: dustNote(bal, B.keeperFee) });
    else if (dust) o.note = dustNote(bal, B.keeperFee);
    return;
  }
  // USDG is at the box
  if (nowS + ACT_MARGIN_S <= B.deadline) {
    move(io, o, "funded", { chain: "robinhood" });
    // the platform fee: the box charges min(order.feeBps, the route's feeBps() now). An order that signed less than
    // the current fee is never filled (the contract would fill it under the fee: the keeper is the gate)
    let cur: number;
    try { cur = await io.feeBps(); } catch { o.note = "Couldn't read the route's fee: retrying."; return; }
    if (feeRefused(B.feeBps, cur, o.created, io.feeSince ? await io.feeSince(cur).catch(() => null) : null)) { o.note = FEE_UNDER_NOTE("buy"); return; }
    // the WHOLE box balance is swapped, at the rate the box will charge (a short swap plus a sweep would cost the user
    // a second keeper fee: audit 2026-12-11 M-2)
    const amountIn = buyAmountIn(bal, { ...B, feeBps: chargedFeeBps(B.feeBps, cur) });
    if (amountIn === null) { o.note = "Less than Layerswap's guaranteed amount arrived: it is refunded after the deadline."; return; }
    if (o.pending?.buy && io.now() - o.pending.buy.at < PENDING_STALE_MS) return;
    // speed S6: the Hyperlane fee read starts now, beside the rescue check and the Kyber build (it was read last)
    const feeRead = stock ? feeOf(io, stock.router) : null;
    feeRead?.catch(() => {});
    if (await paused(io, o, box)) return; // no Kyber builds for a frozen box
    if (!stock) { o.note = DELISTED; return; }
    let route;
    try { route = await routeFor(io, o, USDG, B.stock, amountIn); } catch (e) { o.note = short(e); return; }
    const bad = kyberRouteProblem(route.data, { tokenIn: USDG, tokenOut: B.stock, receiver: box, amountIn });
    if (bad !== null) { benchRoute(io, o); o.note = "The trade route didn't check out: rebuilding."; return; }
    // a route under the floor would only revert (Slippage): wait for a better one until the deadline (B6)
    if (route.out * 10n ** 18n < amountIn * B.minRate) { benchRoute(io, o); o.note = "The price is under your floor right now: retrying until the deadline."; return; }
    // web audit M7: the pool's price against the market's, in market hours; outside the band nothing is bought
    const px = await io.priceGate({ ticker: o.ticker, token: B.stock, decimals: stock.decimals, usdg: amountIn, tokens: route.out }).catch(() => ({ ok: false, note: "The price can't be checked right now: retrying." }));
    if (!px.ok) { benchRoute(io, o); o.note = `${px.note ?? "The price can't be checked right now."} Your order waits until its deadline, then refunds.`; return; }
    const r = await fire(io, o, "buy", "openAndBuy", [B, c.venues.kyber, amountIn, route.data], await feeRead!);
    if (r === "success") {
      move(io, o, "bought", { tx: o.txs.buy, chain: "robinhood" });
      io.relayToStarknet(o.txs.buy as Hex);
      move(io, o, "relaying");
    }
    return;
  }
  // not bought by the deadline (B4 / B5 / B7): the USDG goes home as S-USDG (the keeper may refund at once; anyone
  // else only after EXIT_GRACE). Never sent when the box would revert Nothing() (no more than the keeper fee there)
  if (nowS > B.deadline) {
    move(io, o, "expired");
    if (!exitRuns(bal, B.keeperFee)) { o.note = dustNote(bal, B.keeperFee); return; }
    const r = await fire(io, o, "refund", "refundBuy", [B], await feeOf(io, c.usdg.router));
    if (r === "success") { move(io, o, "refunding", { tx: o.txs.refund, chain: "robinhood" }); io.relayToStarknet(o.txs.refund as Hex); }
  }
}

/** What a too-small balance in a buy box can still do (RhBuyBox.refund, RhStockRoute._grace): more than the keeper
 *  fee can be refunded by anyone once the keeper-only 24 hours after the deadline are over; at or under the keeper fee
 *  the contract refuses a refund (Nothing()) and only the user's own rescue moves it. */
export const DUST_NOTE_REFUNDABLE = "The order's box holds a balance too small for STARKPad to refund (it wouldn't cover the refund's own cost). From 24 hours after the deadline anyone can call refundBuy for it on the stock chain; your own rescue works sooner.";
export const DUST_NOTE_UNDER_FEE = "The order's box holds no more than the keeper fee. The contract refuses a refund that small: only your own rescue can move it.";
export const dustNote = (bal: bigint, keeperFee: bigint) => (exitRuns(bal, keeperFee) ? DUST_NOTE_REFUNDABLE : DUST_NOTE_UNDER_FEE);

/** Audit H1: the sale's burn, decided by Starknet alone. Candidates (the page's hints, newest first) are read on chain:
 *  the one whose receipt holds this order's own dispatch is the burn; a reverted or foreign transaction is dropped and
 *  changes nothing (it used to end the sale as "abandoned"); one Starknet never shows lapses after HINT_TTL_MS. With no
 *  usable hint the mailbox's dispatches are searched from the confirm block on, every BURN_SCAN_MS. */
async function findBurn(io: RouteBIo, o: RouteBOrder, e: SnBurnExpect): Promise<string | null> {
  const take = (tx: string) => { o.burnTx = tx; o.snTx = tx; o.hints = undefined; return tx; };
  const legacy = o.snTx && !o.burnTx ? [{ tx: o.snTx, at: o.created }] : [];
  for (const h of [...legacy, ...(o.hints ?? [])]) {
    let r;
    try { r = await io.snTx(h.tx); } catch { continue; } // unreadable now: kept for the next pass
    if (r === null) { if (io.now() - h.at > HINT_TTL_MS) { dropHint(o, h.tx); if (o.snTx === h.tx) o.snTx = undefined; } continue; }
    if (r.status === "success" && snBurnOf(r.events, e)) return take(h.tx);
    dropHint(o, h.tx);
    if (o.snTx === h.tx) o.snTx = undefined;
    if (r.status === "reverted") o.note = "A Starknet transaction sent for this sale reverted. If it was yours, nothing moved: you can sign again until the deadline.";
  }
  if (o.snFromBlock === undefined || io.now() - (o.burnScanAt ?? 0) < BURN_SCAN_MS) return null;
  o.burnScanAt = io.now();
  const found = await io.snBurnScan(e, o.burnScanned ?? o.snFromBlock).catch(() => null);
  if (!found) return null;
  if (!found.tx) {
    o.burnScanned = found.next;
    if (found.done) o.burnScanDone = io.now();
    return null;
  }
  // the scan's find is checked like any candidate (its full receipt); the cursor only moves past it once it is taken
  const r = await io.snTx(found.tx).catch(() => null);
  if (r && r.status === "success" && snBurnOf(r.events, e)) { o.burnScanned = found.next; return take(found.tx); }
  return null;
}
/** A sale nobody signed: past its end plus the grace, no candidate left, and (when the search can run) Starknet
 *  searched to its head AFTER that moment with no burn found. Only then is "abandoned" true. */
function sellUnsigned(io: RouteBIo, o: RouteBOrder, end: bigint): boolean {
  const cut = end + UNSIGNED_GRACE_S;
  if (BigInt(Math.floor(io.now() / 1000)) <= cut || o.hints?.length || o.snTx || o.burnTx) return false;
  return o.snFromBlock === undefined || (o.burnScanDone ?? 0) > Number(cut) * 1000;
}

async function stepSell(io: RouteBIo, c: RouteBConfig, o: RouteBOrder) {
  // audit round 2 L-11: a delisted stock still has its burn relayed and its stock returned (from the order's own
  // record of the route); only the sale itself is off
  const S = sellFromWire(o.sell!), box = o.box, listed = c.stocks[o.ticker], stock = listed ?? o.stockRef;
  if (!stock) { o.note = DELISTED; return; }
  const nowS = BigInt(Math.floor(io.now() / 1000));
  const end = S.deadline < S.lsExpiry ? S.deadline : S.lsExpiry;
  const st = await io.boxState(box);
  // audit round 2 M-1: a returned sale is watched for AFTER_END_WATCH_MS; stock released into the box after the
  // return (a burn delivered late) is swept home as S- (RhSellBox.sweep takes the order's own token once done)
  if (o.state === "returned") {
    if (st === BOX_UNDONE && !o.txs.lateSweep && (await io.balance(S.token, box)) > 0n) {
      const r = await fire(io, o, "lateSweep", "sweepSell", [S, S.token], await feeOf(io, stock.router));
      if (r === "success") o.note = "Stock that reached the box after the return was sent back to you as S-.";
    }
    if (o.txs.lateSweep) io.relayToStarknet(o.txs.lateSweep as Hex);
    return;
  }
  if (st === BOX_UNDONE) {
    const ev = o.txs.return ? { tx: o.txs.return as Hex } : await boxEvent(io, o, box, ["Returned"]);
    if (!ev) { o.note = "Finding the box's transaction."; return; }
    o.txs.return ??= ev.tx;
    move(io, o, "returning", { tx: ev.tx, chain: "robinhood" });
    const rc = await deliveredOnStarknet(io, io.relayToStarknet(ev.tx));
    if (rc) move(io, o, "returned", { chain: "starknet", receipt: rc });
    return;
  }
  if (st === BOX_DONE) {
    const ev = o.txs.sell ? { tx: o.txs.sell as Hex } : await boxEvent(io, o, box, ["Sold"]);
    if (ev) o.txs.sell ??= ev.tx;
    move(io, o, "sold", { tx: ev?.tx, chain: "robinhood" });
    if (ev) io.relayToStarknet(ev.tx); // a surplus S-USDG return rides in the sale's transaction (none: a no-op)
    const ls = await io.lsSwap(o.ls.id).catch(() => null);
    const s = ls?.status ?? "";
    if (s === "completed") {
      const out = ls?.transactions?.find((t) => t.type === "output")?.transaction_hash;
      const ok = out && (await io.snReceipt(out).catch(() => null)) === "success";
      move(io, o, "ls_pending", { chain: "layerswap" });
      if (ok) { o.txs.output = out!; move(io, o, "delivered", { tx: out, chain: "starknet", receipt: out }); }
    } else if (s === "failed" || s === "pending_refund" || s === "refunded") {
      move(io, o, "ls_failed", { chain: "layerswap" });
      // Layerswap refunds USDG to the user's home box (S8): the keeper flushes it home as S-USDG (anyone else only
      // EXIT_GRACE after a noteHome notice)
      const home = await io.balance(USDG, o.homeBox);
      if (home >= SWEEP_MIN) {
        move(io, o, "home_refunded", { chain: "robinhood" });
        const r = await flushHome(io, c, o, "flush");
        if (r === "success") move(io, o, "flushing", { tx: o.txs.flush, chain: "robinhood" });
      }
      if (o.txs.flush) {
        const rc = await deliveredOnStarknet(io, io.relayToStarknet(o.txs.flush as Hex));
        if (rc) move(io, o, "refunded", { chain: "starknet", receipt: rc });
      }
    } else move(io, o, "ls_pending", { chain: "layerswap" });
    // a surplus the sale didn't send (below SURPLUS_MIN or no fee) waits in the box for `sweepSell`
    // (a USDG sweep pays the caller one more keeper fee and reverts Nothing() at or under it: sweepWorthIt)
    if (!o.pending?.sweep && sweepWorthIt(await io.balance(USDG, box), S.keeperFee)) await fire(io, o, "sweep", "sweepSell", [S, USDG], await feeOf(io, c.usdg.router));
    if (o.txs.sweep) io.relayToStarknet(o.txs.sweep as Hex); // audit L1: a sweep is a Hyperlane message too
    return;
  }
  const bal = await io.balance(S.token, box);
  if (bal < S.amount) {
    // audit M6 + round 2 M-1: a balance short of the order is never returned. A release always brings exactly the
    // order's amount, so anything less is a donation (one wei is enough to fake one): returning it would finalise the
    // sale as "returned" and strand the real release that lands later. The order waits for its own full release
    // (then returns it below, or sells it while it can); stock that still lands after a return is swept home.
    const burn = o.burnTx ?? (await findBurn(io, o, { mailbox: STARKNET_WARP.mainnet.mailbox, sToken: stock.sToken, router: stock.router, box, amount: S.amount }));
    if (!burn) {
      if ((o.state === "confirmed" || o.state === "submitted") && sellUnsigned(io, o, end)) move(io, o, "abandoned", { note: "No burn for this sale was found on Starknet by its deadline: nothing moved." });
      return;
    }
    // a sale that had ended unsigned and whose burn turned up late is taken up again (the one move back from an end)
    if (o.state === "abandoned") enter(io, o, "burned", { tx: burn, chain: "starknet" });
    else move(io, o, "burned", { tx: burn, chain: "starknet" });
    // audit 2026-12-11 M-2 (a): a burn that lands when the sale can no longer happen is released (and later returned)
    // at the keeper's cost only inside the account's daily allowance
    const live = nowS + ACT_MARGIN_S <= end;
    if (!live && !(await latePaid(io, o))) return;
    // audit 2026-12-11 M-1: the keeper announces the release (RhStockRoute.expectRelease) so it may use the router's
    // sale reserve: only for an order that can still sell, whose burn was seen, and whose quote meets its floor
    // round 2 H-1 / ROUND2_WEB_FOLLOWUPS item 1: the order always goes with the release; offered as a LIVE sale only
    // while it can sell and its quote meets its floor, else lateOnly (announced only if its release can never pass on
    // the public part: the relay's announcePlan). M-6: a live announcement needs ANNOUNCE_LIVE_LEFT_S left there.
    // audit round 3 R3-2: no live announcement while the user's rescue of this box is pending (the relay reads it
    // again right before each send); with a keeper relay, a live sale goes as ONE sellOrRevert with a checked plan
    let liveSale = live && !!listed && !(await rescueBlocks(io, o, box)) && (await announceable(io, o, S));
    let plan: SellPlan | undefined;
    if (liveSale && c.keeperRelay) {
      if (!io.relayReady?.()) { liveSale = false; o.note = "The keeper relay isn't ready (its operator is not this keeper's key): the sale waits."; }
      else {
        const p = await sellPlan(io, c, o, S, stock.decimals, box);
        if (p.ok) plan = { venueId: p.venueId, data: p.data, value: p.value };
        else { liveSale = false; o.note = p.note; }
      }
    }
    liveSale = liveSale && (await announceMetered(io, o)) && (await announceRouterMetered(io, o, stock.router, S.amount));
    const rel = io.relayToRobinhood(burn, { router: stock.router, box, amount: S.amount, announce: S, ...(liveSale ? (plan ? { sell: plan } : {}) : { lateOnly: true }) });
    if (rel.sold) { move(io, o, "released", { chain: "robinhood" }); o.note = undefined; return; }
    if (rel.held) move(io, o, "held", { note: rel.error });
    else if (rel.error) o.note = rel.error;
    return;
  }
  move(io, o, "released", { chain: "robinhood" });
  if (!listed && nowS <= end) { o.note = `${DELISTED} The stock goes back to you after the order's deadline.`; return; }
  if (nowS + ACT_MARGIN_S <= end) {
    if (o.pending?.sell && io.now() - o.pending.sell.at < PENDING_STALE_MS) return;
    if (await paused(io, o, box)) return;
    const plan = await sellPlan(io, c, o, S, stock.decimals, box);
    if (!plan.ok) { o.note = plan.note; return; }
    const r = await fire(io, o, "sell", "openAndSell", [S, plan.venueId, plan.data], plan.value);
    if (r === "success") move(io, o, "sold", { tx: o.txs.sell, chain: "robinhood" });
    return;
  }
  if (nowS > end) {
    move(io, o, "returning");
    if (!(await latePaid(io, o))) return;
    const r = await fire(io, o, "return", "returnSell", [S], await feeOf(io, stock.router));
    if (r === "success") io.relayToStarknet(o.txs.return as Hex);
  }
}
/** The checks a sale must pass right now and the Kyber route it sells with (the keeper's `openAndSell`, and since
 *  audit round 3 R3-2 the relay's one-transaction `sellOrRevert`). `value`: msg.value for the surplus S-USDG return
 *  when the fill beats the floor (the box refunds what it doesn't use); Starknet audit H1: while the Robinhood ->
 *  Starknet lane is held, no value is attached, so the box dispatches nothing (a surplus without msg.value waits in
 *  the box for sweepSell, itself gated in `fire`). */
async function sellPlan(io: RouteBIo, c: RouteBConfig, o: RouteBOrder, S: SellOrder, decimals: number, box: Address): Promise<({ ok: true } & SellPlan) | { ok: false; note: string }> {
  let cur: number;
  try { cur = await io.feeBps(); } catch { return { ok: false, note: "Couldn't read the route's fee: retrying." }; }
  if (feeRefused(S.feeBps, cur, o.created, io.feeSince ? await io.feeSince(cur).catch(() => null) : null)) return { ok: false, note: FEE_UNDER_NOTE("sell") };
  const rate = chargedFeeBps(S.feeBps, cur);
  let data: Hex = "0x";
  if (S.token !== USDG) {
    let route;
    try { route = await routeFor(io, o, S.token, USDG, S.amount); } catch (e) { return { ok: false, note: short(e) }; }
    if (kyberRouteProblem(route.data, { tokenIn: S.token, tokenOut: USDG, receiver: box, amountIn: S.amount }) !== null) { benchRoute(io, o); return { ok: false, note: "The trade route didn't check out: rebuilding." }; }
    if (route.out < S.minOut) { benchRoute(io, o); return { ok: false, note: "The price is under your floor right now: retrying until the deadline." }; }
    // RhSellBox.sell reverts Short unless the proceeds cover the fee, the keeper fee and the Layerswap amount
    if (!sellPays(route.out, S, rate)) { benchRoute(io, o); return { ok: false, note: "The price doesn't cover the fees and your Layerswap amount right now: retrying until the deadline." }; }
    const px = await io.priceGate({ ticker: o.ticker, token: S.token, decimals, usdg: route.out, tokens: S.amount }).catch(() => ({ ok: false, note: "The price can't be checked right now: retrying." }));
    if (!px.ok) { benchRoute(io, o); return { ok: false, note: `${px.note ?? "The price can't be checked right now."} Your sale waits until its deadline, then the stock goes back to you.` }; }
    data = route.data;
  }
  const surplusLane = await laneOf(io, "rhsn");
  return { ok: true, venueId: c.venues.kyber, data, value: surplusLane.ok ? await feeOf(io, c.usdg.router) : 0n };
}

/** Audit round 2 M-6: live announcements are metered per Starknet account (ANNOUNCE_PER_DAY a day; io.announceMeter,
 *  optional: absent = allowed). Once counted for an order it stays allowed for that order. */
export const ANNOUNCE_PER_DAY = 6;
/** Audit round 3 R3-2: the router meter's pure step: entries [ms, amount] of the last hour; ok when the sum with
 *  `amount` stays within ANNOUNCE_RESERVES_PER_HOUR x `saleCap` (a router with no reserve: nothing to protect, ok). */
export function takeRouterAnnounce(cur: readonly [number, string][], now: number, amount: bigint, saleCap: bigint): { ok: boolean; next: [number, string][] } {
  const live = cur.filter(([t]) => now - t < 3_600_000);
  if (saleCap === 0n) return { ok: true, next: live };
  const sum = live.reduce((a, [, x]) => a + BigInt(x), 0n);
  if (sum + amount > ANNOUNCE_RESERVES_PER_HOUR * saleCap) return { ok: false, next: live };
  return { ok: true, next: [...live, [now, amount.toString()]] };
}
/** Audit round 3 R3-2: also per router, globally: the live announcements of one router in the last hour may add up to
 *  at most ANNOUNCE_RESERVES_PER_HOUR x its sale reserve (io.announceRouterMeter, optional: absent = allowed). Counted
 *  once per order, like the account meter. */
export const ANNOUNCE_RESERVES_PER_HOUR = 2n;
async function announceRouterMetered(io: RouteBIo, o: RouteBOrder, router: Address, amount: bigint): Promise<boolean> {
  if (o.announceRouterOk || !io.announceRouterMeter) return true;
  const ok = await io.announceRouterMeter(router, amount).catch(() => false);
  if (ok) o.announceRouterOk = true;
  return ok;
}
/** Audit round 3 R3-2: a pending rescue of the box (or an unreadable one) blocks a live announcement. */
async function rescueBlocks(io: RouteBIo, o: RouteBOrder, box: Address): Promise<boolean> {
  const rp = await io.rescuePending(box).catch(() => null);
  if (rp === false) return false;
  o.note = rp === null ? "Couldn't read the box's rescue state: retrying." : RESCUE_HOLD_NOTE;
  return true;
}
async function announceMetered(io: RouteBIo, o: RouteBOrder): Promise<boolean> {
  if (o.announceOk || !io.announceMeter) return true;
  const ok = await io.announceMeter(o.snUser).catch(() => false);
  if (ok) o.announceOk = true;
  return ok;
}
/** A sale's release is announced only when its quote meets its floor right now (an S-USDG cash-out needs no quote):
 *  the reserve is for sales that will happen. A quote that can't be read is not announced (public room only). */
async function announceable(io: RouteBIo, o: RouteBOrder, S: SellOrder): Promise<boolean> {
  if (S.token === USDG) return true;
  try { return (await routeFor(io, o, S.token, USDG, S.amount)).out >= S.minOut; } catch { return false; }
}

// ───────────────────────────── the live chain behind RouteBIo ─────────────────────────────

const RESCUE_EXECUTED = getAbiItem({ abi: routeAbi, name: "RescueExecuted" });
export function liveRouteBIo(c: RouteBConfig): RouteBIo {
  const pc = rh();
  return {
    now: () => Date.now(),
    head: () => pc.getBlockNumber(),
    boxState: async (box) => (((await pc.getCode({ address: box })) ?? "0x").length > 2 ? Number(await pc.readContract({ address: box, abi: boxAbi, functionName: "state" })) : null),
    balance: (token, who) => pc.readContract({ address: token, abi: erc20ReadAbi, functionName: "balanceOf", args: [who] }),
    boxLogs: async (box, from, to) => {
      const logs = await pc.getLogs({ address: box, fromBlock: from, toBlock: to });
      return parseEventLogs({ abi: boxAbi, logs, strict: false }).filter((l) => !!l.transactionHash)
        .map((l) => {
          const a = l.args as { messageId?: Hex; lsId?: Hex; amount?: bigint };
          return { name: l.eventName as string, tx: l.transactionHash as Hex, block: l.blockNumber ?? 0n, messageId: a.messageId, lsId: a.lsId, amount: a.amount };
        });
    },
    hypFee: (router) => pc.readContract({ address: router, abi: collateralAbi, functionName: "quoteGasPayment", args: [358974494] }),
    send: (fn, args, value, nonce) => rhKeeperWrite({ address: c.route, abi: routeAbi, functionName: fn, args, value, nonce }),
    feeBps: () => readRouteFeeBps(c),
    feeSince: routeFeeSince,
    homeNotice: async (box, token) => {
      const r = await pc.readContract({ address: c.route, abi: routeAbi, functionName: "homeNotice", args: [box, token] });
      return { since: BigInt(r[0]), amount: BigInt(r[1]) };
    },
    lateExit: (snUser) => kvMutate<number[], boolean>(`snb:late:${BigInt(snUser).toString(16)}`, () => [], (cur) => { const r = takeLateExit(cur, Date.now()); return r.ok ? { next: r.next, result: true } : { result: false }; }),
    announceRouterMeter: async (router, amount) => {
      const cap = BigInt((await pc.readContract({ address: c.ism, abi: guardIsmAbi, functionName: "saleBucket", args: [router] }))[0]);
      return kvMutate<[number, string][], boolean>(`snb:announce:r:${router.toLowerCase()}`, () => [], (cur) => {
        const r = takeRouterAnnounce(cur, Date.now(), amount, cap);
        return r.ok ? { next: r.next, result: true } : { result: false };
      });
    },
    relayReady: () => { const k = keeperAddress(); return !!(k && c.keeperRelay && c.keeperRelayOperator && k.toLowerCase() === c.keeperRelayOperator.toLowerCase()); },
    announceMeter: (snUser) => kvMutate<number[], boolean>(`snb:announce:${BigInt(snUser).toString(16)}`, () => [], (cur) => { const r = takeLateExit(cur, Date.now(), ANNOUNCE_PER_DAY); return r.ok ? { next: r.next, result: true } : { result: false }; }),
    receipt: async (hash, waitMs) => {
      try {
        const r = waitMs > 0 ? await pc.waitForTransactionReceipt({ hash, timeout: waitMs, pollingInterval: 100 }) : await pc.getTransactionReceipt({ hash });
        return r.status === "success" ? "success" : "reverted";
      } catch { return null; }
    },
    kyber: (tokenIn, tokenOut, amountIn, box) => kyberRoute(tokenIn, tokenOut, amountIn, box),
    lsSwap: async (id) => (LS_SWAP_ID.test(id) ? (await lsFetch<{ swap: LsSwapView }>(`/swaps/${encodeURIComponent(id)}`)).swap : null),
    snReceipt: (tx) => snTxStatus(tx),
    snTx: async (tx) => {
      let r: { execution_status?: string; finality_status?: string; events?: SnEvent[] } | null;
      try {
        r = await snRpc<{ execution_status?: string; finality_status?: string; events?: SnEvent[] }>("starknet_getTransactionReceipt", { transaction_hash: hexFelt(BigInt(tx)) });
      } catch (e) {
        if (e instanceof StarknetRpcError && e.code === 29) return null; // TXN_HASH_NOT_FOUND
        throw e;
      }
      if (r?.execution_status === "REVERTED") return { status: "reverted" };
      if (r?.execution_status === "SUCCEEDED" && /PRE_CONFIRMED|ACCEPTED_ON_L2|ACCEPTED_ON_L1/.test(r.finality_status ?? "")) return { status: "success", events: r.events ?? [] };
      return null;
    },
    snBurnScan: async (e, from) => {
      const head = Number(await snRpc<number>("starknet_blockNumber", []));
      if (!Number.isSafeInteger(head)) throw new Error("no Starknet head");
      if (head < from) return { tx: null, next: from, done: true };
      let token: string | undefined, seen = from;
      for (let page = 0; page < BURN_SCAN_PAGES; page++) {
        const r = await snRpc<{ events: { keys: string[]; data: string[]; transaction_hash?: string; block_number?: number }[]; continuation_token?: string }>("starknet_getEvents", {
          filter: { address: hexFelt(BigInt(e.mailbox)), keys: [[SN_SELECTOR.Dispatch]], from_block: { block_number: from }, to_block: { block_number: head }, chunk_size: 500, ...(token ? { continuation_token: token } : {}) },
        });
        for (const ev of r.events ?? []) {
          const m = snDispatchMessage({ from_address: e.mailbox, keys: ev.keys, data: ev.data });
          if (m && ev.transaction_hash && isSaleBurn(m, e)) return { tx: ev.transaction_hash, next: head + 1, done: false };
          if (typeof ev.block_number === "number" && ev.block_number > seen) seen = ev.block_number;
        }
        token = r.continuation_token;
        if (!token) return { tx: null, next: head + 1, done: true };
      }
      return { tx: null, next: seen, done: false }; // more pages than one pass reads: go on from the last block seen
    },
    nonce: () => rhKeeperNonce(),
    relayToStarknet: (rhTx) => relayRhToSn(c, rhTx),
    relayToRobinhood: (snTx, expect) => relaySnToRh(c, snTx, expect),
    rescuePending: (box) => pc.readContract({ address: c.route, abi: routeAbi, functionName: "rescuePending", args: [box] }),
    rescueOf: async (box) => {
      const r = await pc.readContract({ address: c.route, abi: routeAbi, functionName: "rescueOf", args: [box] });
      return { action: Number(r[1]), lsExpiry: BigInt(r[6]), notBefore: BigInt(r[7]), vetoed: r[8] };
    },
    rescueLogs: async (box, from, to) => {
      const logs = await pc.getLogs({ address: c.route, event: RESCUE_EXECUTED, args: { box }, fromBlock: from, toBlock: to });
      return logs.filter((l) => !!l.transactionHash).map((l) => ({ tx: l.transactionHash as Hex, block: l.blockNumber ?? 0n, action: Number(l.args.action ?? 0) }));
    },
    lsRescueSwapId: async (lsId) => (await kvLoad<LsRescueOffer | null>(lsrKey(lsId), null))?.swapId ?? null,
    laneFresh: (lane, o) => laneReader(c).read(lane, o),
    outstanding: { get: () => kvLoad<number | null>("snb:lane:rhsn:out", null), set: (i) => kvSave("snb:lane:rhsn:out", i, 86_400) },
    priceGate: async (p) => priceGate({ ...p, poolRef: await offHoursPoolRef(p.ticker) }),
  };
}

let ticking = 0;
/** Audit round 3 R3-3: one waiting queue per scheduleClass and a cap per class. Class 0 (paid or proven) may use every
 *  slot and is always handed a freed slot before any waiting class 1 or 2 pass; classes 1 and 2 (unsigned / dust) run
 *  at most CLASS_SLOTS[cls] at a time each, so at least TICKS_MAX - 2 slots are always class 0's. Nothing is dropped. */
export const CLASS_SLOTS = [TICKS_MAX, 1, 1] as const;
const classRunning = [0, 0, 0];
const slotWaiters: (() => void)[][] = [[], [], []];
const queued = new Set<string>();
const waitingCount = () => slotWaiters[0].length + slotWaiters[1].length + slotWaiters[2].length;
async function takeSlot(cls: 0 | 1 | 2) {
  if (ticking < TICKS_MAX && classRunning[cls] < CLASS_SLOTS[cls] && (cls === 0 || !slotWaiters[0].length)) { ticking++; classRunning[cls]++; return; }
  await new Promise<void>((r) => slotWaiters[cls].push(r)); // started by dispatchSlots (counted there)
}
function dispatchSlots() {
  while (ticking < TICKS_MAX) {
    const cls = ([0, 1, 2] as const).find((k) => slotWaiters[k].length && classRunning[k] < CLASS_SLOTS[k]);
    if (cls === undefined) return;
    ticking++; classRunning[cls]++;
    slotWaiters[cls].shift()!();
  }
}
function giveSlot(cls: 0 | 1 | 2) {
  ticking--; classRunning[cls]--;
  dispatchSlots();
}
/** Audit round 3 R3-3: a class 1 or 2 pass reads Layerswap with this timeout (lsFetch's own is 10 s), so a slow
 *  Layerswap cannot hold their slot for long. Class 0 keeps the full timeout. */
export const LOW_CLASS_LS_MS = 3_000;
function lowClassIo(io: RouteBIo): RouteBIo {
  return { ...io, lsSwap: (id) => Promise.race([io.lsSwap(id), new Promise<never>((_, no) => setTimeout(() => no(new Error("Layerswap is slow: read again on the next pass.")), LOW_CLASS_LS_MS))]) };
}
/** Tests: passes running or waiting in this process (and per class). */
export const routeBQueueDepth = () => ({ running: ticking, waiting: waitingCount() });
export const routeBQueueByClass = () => ({ running: [...classRunning], waiting: slotWaiters.map((w) => w.length) });
/** One keeper pass over one order, safe to call from any number of processes (audit M2, M5, H2):
 *  - at most one pass per order per TICK_MIN_MS, and TICKS_MAX passes at a time in this process (round 2 H-2: the
 *    rest wait their turn in arrival order; a pass for an order already waiting just answers);
 *  - a lease on the order in the shared store, so two processes never step (and so never send for) one order at once,
 *    and the order is read again past the read cache once the lease is held (the other process's pending send is seen);
 *  - the page's hints are taken from their own row into the order as candidates, and forgotten there once saved. */
export async function runRouteBTick(c: RouteBConfig, h: string, io: RouteBIo, store: RouteBStore = kvRouteBStore): Promise<ReturnType<typeof routeBView>> {
  let o = await store.load(h);
  if (!o) throw bad("No such order.", 404);
  // an ended order still watched for late value (watchedAfterEnd) is looked at every AFTER_END_TICK_MS
  const idle = async (x: RouteBOrder) => {
    const late = FINAL_STATES.has(x.state) && watchedAfterEnd(x, io.now());
    if (FINAL_STATES.has(x.state) && !late && !(reopenable(x) && (x.hints?.length || (await store.hints(h)).length))) return true;
    return io.now() - (x.tickedAt ?? 0) < (late ? AFTER_END_TICK_MS : TICK_MIN_MS);
  };
  const qk = h.toLowerCase();
  if ((await idle(o)) || queued.has(qk)) return routeBView(o);
  queued.add(qk);
  const cls = scheduleClass(o);
  if (cls !== 0) io = lowClassIo(io);
  try { await takeSlot(cls); } finally { queued.delete(qk); }
  try {
    const name = `order:${h.toLowerCase()}`;
    if (!(await takeLease(name, TICK_LEASE_MS, store.lease))) return routeBView(o);
    try {
      o = (await store.fresh(h)) ?? o;
      if (await idle(o)) return routeBView(o);
      o.tickedAt = io.now();
      notePassStart(h, o.tickedAt);
      const hinted = await store.hints(h);
      for (const x of [...hinted].reverse()) o.hints = mergeHints(o.hints ?? [], x.tx, x.at);
      if (steppable(o, io.now())) {
        const cur = o;
        persisters.set(cur, (x) => store.save(x));
        try { await stockRouteBStep(io, c, cur); } catch (e) { cur.note = short(e); } finally { persisters.delete(cur); }
      }
      noteWait(o);
      await store.save(o);
      if (hinted.length) await store.dropHints(h, hinted.map((x) => x.tx), FINAL_STATES.has(o.state)).catch(() => {});
    } finally {
      await dropLease(name, { ...store.lease, ...(FINAL_STATES.has(o.state) ? { expireSec: 3_600 } : {}) });
    }
  } finally {
    giveSlot(cls);
  }
  return routeBView(o);
}
/** The keeper's log says why an order is waiting, once per reason (owner 2026-12-14: the slow step left no trace). */
const waitSaid = new Map<string, string>();
function noteWait(o: RouteBOrder) {
  const k = o.hash.toLowerCase(), said = `${o.state}:${o.note ?? ""}`;
  if (FINAL_STATES.has(o.state)) { waitSaid.delete(k); return; }
  if (!o.note || waitSaid.get(k) === said) return;
  waitSaid.set(k, said);
  if (waitSaid.size > 500) waitSaid.delete(waitSaid.keys().next().value as string);
  console.log(`${new Date().toISOString().slice(0, 19)} [route-b keeper] ${k.slice(0, 12)} ${o.side} ${o.ticker} waits in ${o.state}: ${o.note}`);
}
/** Move one order on (idempotent, single-flight per order). */
export function stockRouteBTick(h: string, io?: RouteBIo): Promise<ReturnType<typeof routeBView>> {
  const c = need();
  // web role (audit M5, M9): requests never step an order; the keeper worker does, and the page reads what it saved
  if (routeBRole() !== "keeper" && !io) return loadRouteBOrder(h).then((o) => { if (!o) throw bad("No such order.", 404); return routeBView(o); });
  return once(`snb:${h.toLowerCase()}`, () => runRouteBTick(c, h, io ?? liveRouteBIo(c)));
}

const LS_WAIT = new Set<RouteBState>(["confirmed", "submitted", "ls_pending", "sold", "ls_failed", "rescue_ls"]);
/** Speed S8: a sale proven to be its account's own (its burn seen), whose USDG already went into its Layerswap swap,
 *  waits only on Layerswap's payout: read every TICK_MIN_MS instead of LS_TICK_MS (the payout used to be noticed up to
 *  3 s late). Unsigned, dust and every other Layerswap wait keep LS_TICK_MS (audit round 2 H-2). */
export const lsFast = (o: RouteBOrder) => o.side === "sell" && (o.state === "sold" || o.state === "ls_pending") && ownerProven(o) && scheduleClass(o) === 0;

/** The order's end (a buy: its deadline; a sale: the earlier of its deadline and its Layerswap expiry), seconds. */
export function orderEndS(o: Pick<RouteBOrder, "side" | "buy" | "sell">): number {
  if (o.side === "buy") return o.buy ? Number(o.buy.deadline) : Infinity;
  if (!o.sell) return Infinity;
  const d = Number(o.sell.deadline), e = Number(o.sell.lsExpiry);
  return d < e ? d : e;
}
/** The scheduler's class of an order (lower is served first). 0: proven to be its account's own or holding real value;
 *  1: unsigned, nothing at its box; 2: a buy whose box holds only dust (at or under the keeper fee plus SWEEP_MIN). */
export function scheduleClass(o: RouteBOrder): 0 | 1 | 2 {
  if (o.side === "buy" && o.boxBal !== undefined && !ownerProven(o)) {
    const b = BigInt(o.boxBal), kf = BigInt(o.buy?.keeperFee ?? "0");
    if (b > 0n && b <= kf + SWEEP_MIN) return 2;
  }
  return o.state === "confirmed" && !ownerProven(o) ? 1 : 0;
}
/** Audit round 2 H-2: which orders the keeper loop steps this round, in what order. Pure (tested by simulation).
 *  Each kind is due on its own clock (o.tickedAt): a dust-funded buy every LOW_TICK_MS, an order waiting on Layerswap
 *  or unsigned every LS_TICK_MS, an ended order still watched every AFTER_END_TICK_MS, the rest every pass. Due orders
 *  are served by class (real first), then the oldest end first, one per account per round-robin turn: no account,
 *  and no number of junk orders made after a real one, can push it back. */
export function routeBSchedule(orders: readonly RouteBOrder[], now: number): string[] {
  const due = orders.filter((o) => {
    if (FINAL_STATES.has(o.state) && !watchedAfterEnd(o, now) && !(reopenable(o) && o.hints?.length)) return false;
    const cls = scheduleClass(o), at = o.tickedAt ?? 0;
    const every = FINAL_STATES.has(o.state) ? AFTER_END_TICK_MS : cls === 2 ? LOW_TICK_MS : cls === 1 || (LS_WAIT.has(o.state) && !lsFast(o)) ? LS_TICK_MS : TICK_MIN_MS;
    return now - at >= every;
  });
  const out: string[] = [];
  for (const cls of [0, 1, 2] as const) {
    const byAcct = new Map<string, RouteBOrder[]>();
    for (const o of due.filter((x) => scheduleClass(x) === cls).sort((a, b) => orderEndS(a) - orderEndS(b) || a.created - b.created)) {
      const k = String(o.snUser).toLowerCase();
      byAcct.set(k, [...(byAcct.get(k) ?? []), o]);
    }
    // round-robin: each account's oldest-ending order, accounts taken by their oldest end, then each one's next
    const queues = [...byAcct.values()].sort((a, b) => orderEndS(a[0]) - orderEndS(b[0]) || a[0].created - b[0].created);
    for (let i = 0; queues.some((q) => q.length > i); i++) for (const q of queues) if (q[i]) out.push(q[i].hash);
  }
  return out;
}
/** ROUND2_WEB_FOLLOWUPS item 2: the guard's reserve opens to EVERY release once no keeper has announced anything for
 *  KEEPERLESS (7 days; the keeper-less exit). While the keeper runs it keeps the reserve keeper-gated with one
 *  announcement (of a dead 1-unit order: an unused announcement does nothing) when the last is HEARTBEAT_AFTER_S old. */
export const HEARTBEAT_AFTER_S = 6 * 86_400;
export const heartbeatDue = (lastExpectS: bigint | null, nowS: number) => lastExpectS !== null && nowS - Number(lastExpectS) > HEARTBEAT_AFTER_S;
/** The heartbeat's order: 1 unit of the first stock, from no account (snUser 0), already ended. Never sold or released. */
export function heartbeatOrder(c: RouteBConfig, nowS: number): SellOrder {
  const token = (Object.values(c.stocks)[0]?.token ?? USDG) as Address;
  return { snUser: `0x${"0".repeat(64)}` as Hex, token, amount: 1n, minOut: 0n, keeperFee: 0n, feeBps: 0, deadline: BigInt(nowS), lsId: `0x${"0".repeat(64)}` as Hex,
    lsReceiver: "0x0000000000000000000000000000000000000000", lsAmount: 0n, lsExpiry: BigInt(nowS), lsAll: false, salt: `0x${BigInt(nowS).toString(16).padStart(64, "0")}` as Hex, lane: 0 };
}
/** Audit round 3 R3-5 / "what must hold at launch" 1: a heartbeat that fails (kill switch, no gas, a revoked keeper,
 *  an unreadable lastExpect) PAGES (STOCK_ROUTE_B_ALERT_URL) and is retried every HEARTBEAT_RETRY_MS instead of the
 *  usual HEARTBEAT_EVERY_MS. The same alarm is sent again at most every HEARTBEAT_REALARM_MS. */
export const HEARTBEAT_EVERY_MS = 10 * 60_000, HEARTBEAT_RETRY_MS = 60_000, HEARTBEAT_REALARM_MS = 30 * 60_000;
export interface HeartbeatDeps {
  nowS(): number;
  /** SStockGuardIsm.lastExpect (unix s); throws when unreadable */
  lastExpect(): Promise<bigint>;
  /** the announcement, mined and not reverted; throws otherwise */
  send(nowS: number): Promise<void>;
  notify(a: SilenceAlarm): Promise<void>;
}
export interface HeartbeatState { failing?: boolean; alarmed?: Record<string, number> }
/** One heartbeat check. Never throws. "ok" = not due; "sent" = announced; "failed" / "unread" = paged (or will be
 *  again after HEARTBEAT_REALARM_MS) and to be retried soon. */
export async function heartbeatStep(d: HeartbeatDeps, st: HeartbeatState): Promise<"ok" | "sent" | "failed" | "unread"> {
  const nowS = d.nowS();
  const alarm = async (a: SilenceAlarm) => {
    const last = st.alarmed?.[a.key];
    if (last !== undefined && nowS * 1000 - last < HEARTBEAT_REALARM_MS) return;
    st.alarmed = { ...st.alarmed, [a.key]: nowS * 1000 };
    await d.notify(a).catch(() => {});
  };
  let last: bigint;
  try { last = await d.lastExpect(); } catch (e) {
    st.failing = true;
    await alarm({ key: "heartbeat:unread", level: "page", text: `The keeper couldn't read the guard's lastExpect (${short(e)}): the 6-day heartbeat can't be checked. The sale reserve opens to everyone 7 days after the last announcement.` });
    return "unread";
  }
  if (!heartbeatDue(last, nowS)) { st.failing = false; st.alarmed = {}; return "ok"; }
  try {
    await d.send(nowS);
    st.failing = false; st.alarmed = {};
    return "sent";
  } catch (e) {
    st.failing = true;
    const leftS = Number(last) + 7 * 86_400 - nowS;
    await alarm({ key: "heartbeat:failed", level: "page", text: `The keeper's heartbeat announcement failed (${short(e)}). Last announcement ${Math.round((nowS - Number(last)) / 3600)} h ago; the sale reserve opens to every release in ${leftS > 0 ? `${Math.round(leftS / 3600)} h` : "-, it is open now"}. Retrying every ${HEARTBEAT_RETRY_MS / 1000} s.` });
    return "failed";
  }
}
export function liveHeartbeatDeps(c: RouteBConfig): HeartbeatDeps {
  return {
    nowS: () => Math.floor(Date.now() / 1000),
    lastExpect: async () => BigInt(await rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "lastExpect" })),
    send: async (nowS) => {
      const { hash } = await rhKeeperWrite({ address: c.route, abi: routeAbi, functionName: "expectRelease", args: [heartbeatOrder(c, nowS)] });
      const rc = await rh().waitForTransactionReceipt({ hash, timeout: 60_000, pollingInterval: 500 });
      if (rc.status !== "success") throw new Error(`the announcement ${hash} reverted`);
    },
    notify: (a) => notifySilence("keeper", a),
  };
}
/** The guard's reserve state for the keeper's --status (round 3): lastExpect, its age, reserveOpen, expectFloor. */
export async function routeBGuardStatus(): Promise<{ lastExpect: string; ageH: number; reserveOpen: boolean; heartbeatDue: boolean; expectFloor: string } | { error: string }> {
  try {
    const c = need();
    const [le, open, floor] = await Promise.all([
      rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "lastExpect" }),
      rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "reserveOpen" }),
      rh().readContract({ address: c.ism, abi: guardIsmAbi, functionName: "expectFloor" }),
    ]);
    const nowS = Math.floor(Date.now() / 1000);
    return { lastExpect: new Date(Number(le) * 1000).toISOString(), ageH: Math.round((nowS - Number(le)) / 36) / 100, reserveOpen: open, heartbeatDue: heartbeatDue(BigInt(le), nowS), expectFloor: BigInt(floor) === 0n ? "0 (nothing voided)" : new Date(Number(floor) * 1000).toISOString() };
  } catch (e) { return { error: short(e) }; }
}
/** Ended orders the keeper still watches for late value (abandoned buys, returned sales; AFTER_END_WATCH_MS). */
export const watchedRouteBOrders = () => kvLoad<string[]>(WKEY, []);

const IDLE = Symbol("idle");
/** How often the loop reads the stock chain's head (and the Transfer logs behind it): every pass (250 ms) while an
 *  order is open, every HEAD_WATCH_MS while only ended orders are still watched for late value, every HEAD_IDLE_MS
 *  with nothing to watch (the head is only kept current). Orders' own passes are not slowed by this. */
export const HEAD_WATCH_MS = 2_000, HEAD_IDLE_MS = 5_000, POLL_BACKOFF_MAX_MS = 8_000;
export const headGapMs = (live: number, watched: number, pollMs = 250) => (live > 0 ? pollMs : watched > 0 ? HEAD_WATCH_MS : HEAD_IDLE_MS);
/** After the n-th failed read in a row the next one waits 0.5 s, 1 s, 2 s ... up to POLL_BACKOFF_MAX_MS. */
export const pollBackoffMs = (n: number) => Math.min(POLL_BACKOFF_MAX_MS, 250 * 2 ** Math.min(n, 6));
/** The long-running keeper (run by a worker process, never by a request): a 250 ms Transfer-log poll on the
 *  dedicated Robinhood RPC wakes an order the instant its USDG (buy) or released stock (sell) lands on its box; every
 *  pending order is moved on each second (relays, Layerswap); waiting orders' routes are refreshed every 5 s. */
export async function stockRouteBLoop(opts: { signal?: AbortSignal; pollMs?: number } = {}) {
  const c = need();
  const io = liveRouteBIo(c);
  const pc = rh();
  let last = await pc.getBlockNumber();
  let slow = 0;
  const watched = new Map<string, string>(); // box -> order hash
  let live = 0, fails = 0, headAt = 0;
  const beat: HeartbeatState = {}, beatDeps = liveHeartbeatDeps(c);
  let beatAt = 0, beating = false;
  const wakes = new WakeQueue();
  let known: RouteBOrder[] = [];
  const unhook = onRelaySettled((key) => { for (const h of relayOwners(key, known)) wakes.add(h, Date.now()); });
  while (!opts.signal?.aborted) {
    const t0 = Date.now();
    try {
      if (slow++ % 4 === 0) {
        watched.clear();
        // audit round 2 H-2: every unfinished order AND every ended one still watched for late value, stepped in
        // routeBSchedule's order (real orders first, oldest end first, round-robin per account; dust last and rarely).
        // Orders that only wait on Layerswap are read every LS_TICK_MS (its API, not the chain); the Transfer poll
        // below still wakes any order the instant its USDG or stock lands. Passes over the slot limit wait their turn.
        const ids = [...new Set([...(await pendingRouteBOrders()), ...(await watchedRouteBOrders().catch(() => []))])];
        const all = (await Promise.all(ids.map((h) => loadRouteBOrder(h).catch(() => null)))).filter((o): o is RouteBOrder => !!o);
        known = all;
        live = all.filter((o) => !FINAL_STATES.has(o.state)).length;
        for (const o of all) {
          if (!FINAL_STATES.has(o.state) || watchedAfterEnd(o, Date.now())) watched.set(o.box.toLowerCase(), o.hash);
          // not awaited (speed audit 2026-12-14): a pre-build is two KyberSwap calls with 6 s timeouts, and awaiting each
          // in turn held the Transfer poll, the wakes and the schedule behind it; one at a time per order
          if (!FINAL_STATES.has(o.state) && slow % 20 === 1 && !prebuilding.has(o.hash)) {
            prebuilding.add(o.hash);
            void prebuildRoute(io, o).catch(() => {}).finally(() => prebuilding.delete(o.hash));
          }
        }
        for (const h of routeBSchedule(all, Date.now())) void stockRouteBTick(h, io).catch(() => {});
        // the heartbeat: every HEARTBEAT_EVERY_MS, every HEARTBEAT_RETRY_MS while it fails (round 3: it pages)
        if (!beating && Date.now() - beatAt >= (beat.failing ? HEARTBEAT_RETRY_MS : HEARTBEAT_EVERY_MS)) {
          beating = true; beatAt = Date.now();
          void heartbeatStep(beatDeps, beat).finally(() => { beating = false; });
        }
      }
      // 24/7: out of hours, sample each stock's on-chain price (the reference the price gate uses); never awaited
      // STOCK_ROUTE_B_POOL_SAMPLER=0 turns the sampler off (the price gate then uses the last-print rule)
      if (alwaysOpen() && process.env.STOCK_ROUTE_B_POOL_SAMPLER !== "0" && !poolSampling && Date.now() - poolSampledAt >= POOL_SAMPLE_EVERY_MS && !usMarketOpen(Date.now())) {
        poolSampling = true; poolSampledAt = Date.now();
        void samplePoolPrices(c).catch(() => {}).finally(() => { poolSampling = false; });
      }
      // 2026-12-14 live: the stock chain's RPC answered "Rate Limit Hit" and the loop kept asking 4 to 8 times a second.
      // The chain is read at the full pace only while an order is open (headGapMs); a failed read backs off below.
      if (Date.now() - headAt < headGapMs(live, watched.size, opts.pollMs)) { for (const h of wakes.due(Date.now(), lastPassStart)) void stockRouteBTick(h, io).catch(() => {}); throw IDLE; }
      headAt = Date.now();
      const head = await pc.getBlockNumber();
      if (head > last && watched.size) {
        const tokens = [USDG, ...Object.values(c.stocks).map((s) => s.token)];
        const logs = await pc.getLogs({ address: tokens, event: erc20TransferEvent[0], args: { to: [...watched.keys()] as Address[] }, fromBlock: last + 1n, toBlock: head });
        for (const l of logs) {
          const h = watched.get(String(l.args.to).toLowerCase());
          if (h) { wakes.add(h, Date.now()); void stockRouteBTick(h, io).catch(() => {}); }
        }
      }
      last = head > last ? head : last;
      for (const h of wakes.due(Date.now(), lastPassStart)) void stockRouteBTick(h, io).catch(() => {});
      fails = 0;
    } catch (e) {
      /* an RPC hiccup: the next poll reads again, later each time it fails in a row (a rate limit needs quiet) */
      if (e !== IDLE) { fails++; headAt = Date.now() + pollBackoffMs(fails); }
    }
    await new Promise((r) => setTimeout(r, Math.max(0, (opts.pollMs ?? 250) - (Date.now() - t0))));
  }
  unhook();
  await drainRouteBPasses(); // audit round 2 M-8: a stop waits for the passes already sending (each saves its hash)
}
/** Speed S1: when each order's last pass started in this process (the keeper is one leader process). */
const passStarts = new Map<string, number>();
function notePassStart(h: string, at: number) {
  const k = h.toLowerCase();
  passStarts.delete(k);
  passStarts.set(k, at);
  if (passStarts.size > 5_000) passStarts.delete(passStarts.keys().next().value as string);
}
export const lastPassStart = (h: string) => passStarts.get(h.toLowerCase());
/** Speed S1: a wake (USDG or stock landing on a box, a relay that ended) is kept until a pass of its order STARTS after
 *  it. A wake that came while the order's pass was running, or inside its TICK_MIN_MS pace, used to be dropped, and the
 *  order then waited for its next scheduled pass (LS_TICK_MS = 3 s for a buy waiting on Layerswap). The pace stays:
 *  a kept wake is retried only once TICK_MIN_MS has passed since the order's last pass. */
export const WAKE_KEEP_MS = 30_000;
export class WakeQueue {
  private w = new Map<string, number>();
  add(h: string, at: number) { const k = h.toLowerCase(); this.w.set(k, Math.max(at, this.w.get(k) ?? 0)); }
  /** The orders to try now. `last` = the order's last pass start. */
  due(now: number, last: (h: string) => number | undefined): string[] {
    const out: string[] = [];
    for (const [k, at] of this.w) {
      const p = last(k);
      if ((p !== undefined && p >= at) || now - at > WAKE_KEEP_MS) { this.w.delete(k); continue; }
      if (p === undefined || now - p >= TICK_MIN_MS) out.push(k);
    }
    return out;
  }
  get size() { return this.w.size; }
}
/** Speed S2: the orders a finished relay belongs to (`rs:<rhTx>` by their transactions, `sr:<snTx>:<box>` by box). */
export function relayOwners(key: string, orders: readonly Pick<RouteBOrder, "hash" | "box" | "txs" | "burnTx" | "snTx">[]): string[] {
  const [kind, a, b] = key.toLowerCase().split(":");
  if (kind === "rs") return orders.filter((o) => Object.values(o.txs ?? {}).some((t) => String(t).toLowerCase() === a)).map((o) => o.hash);
  if (kind === "sr" && b) return orders.filter((o) => o.box.toLowerCase() === b).map((o) => o.hash);
  return [];
}
/** Wait (up to `maxMs`) until no pass is running or waiting in this process. */
export async function drainRouteBPasses(maxMs = 30_000) {
  const t0 = Date.now();
  while ((ticking > 0 || waitingCount() > 0) && Date.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 50));
}
