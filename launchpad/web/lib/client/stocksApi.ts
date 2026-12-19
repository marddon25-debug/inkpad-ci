// STARKPad S- stocks (route B): the ONE module the browser uses to talk to the route B server. Every URL and every
// answer shape lives here, so re-pointing the API is a one-file change.
// Matched to the server as written (app/api/starknet/stock-route-b/route.ts + lib/server/starknet/stockRouteB.ts):
//   GET  ?health=1 | ?order=0x<hash> | ?user=0x<Starknet>
//   POST {action: "quote" | "confirm" | "submitted" | "tick", ...}
//   GET  /config (a 404 falls back to health) and GET /rescue/:hash?action=pay&payTo=0x.. | ?action=layerswap
//        (app/api/starknet/stock-route-b/rescue/[hash]/route.ts: 200 = the calls, seq, why, runsAfter, pending, lane, and
//        for Layerswap the swap to check; 409 = not open, why; Layerswap's 409 / 503 carry `holding`, nothing to sign).
// The server is never trusted for what gets signed: lib/client/stocksVerify.ts re-derives and checks every order.
import { withBase } from "@/lib/basePath";
import type { FundingWire } from "@/lib/starknet/stockRouteBFunding";
import { LS_SUPPORT_URL, ROW_STATES, type Wire, type BuyOrder, type SellOrder, type SnCall, type RouteBState } from "@/lib/starknet/stockRouteB";

export const STOCKS_B_API = "/api/starknet/stock-route-b";

// ───────────────────────────── answer shapes (strings = raw base units) ─────────────────────────────

/** feeBps = the STARKPad fee the order signs (bps; the route's feeBps() when it was made); feeUsdg = that rate's
 *  dollars (USDG, 6 dp) at the order's floor fill. */
export interface QuoteCosts { layerswapUsd?: number; keeperUsdg?: string; feeBps?: number; feeUsdg?: string; hyperlaneStrk?: string; extraFee6?: string;
  /** The ETH funding path only: ETH deposited to Layerswap (wei), ETH the swap is expected to leave in the wallet above it,
   *  the Starknet pool fee and price impact of the USDC -> ETH swap (%). */
  ethDepositWei?: string; ethLeftoverWei?: string; swapPoolFeePct?: number; swapImpactPct?: number }
/** The buy's funding leg (lib/starknet/stockRouteBFunding.ts): "usdc" = Layerswap USDC direct, "eth" = USDC -> ETH on
 *  Starknet then Layerswap ETH, in the same one transaction. maxUsd6 = the largest buy the leg carries now. */
export type { FundingWire };
interface QuoteBase { ticker: string; symbol: string; decimals?: number; pay: string; expect: string; min: string; keeperFee: string; feeBps: number; seconds?: number; costs: QuoteCosts }
/** Buy: `pay` USDC (6 dp) -> `expect` / at least `min` S- (stock decimals). */
export interface BuyQuote extends QuoteBase { side: "buy"; minIn?: string; minRate?: string; funding?: FundingWire; fundingNote?: string; risks?: string[];
  /** STARKStock instant buy (asked for only behind NEXT_PUBLIC_STARKNET_STOCKS_MINT_FIRST): the offer, or why not. */
  instant?: InstantOffer }
/** Prices are USDC per whole share (6 dp); shares in the stock's decimals. */
export type InstantOffer = { ok: true; vault: string; firmPx6: string; livePx6: string; shares: string; standardShares: string; expiresAt: number } | { ok: false; reason: string };
/** Sell: `pay` S- (stock decimals) -> `expect` / at least `min` USDC (6 dp); `waitS` = wait for release room. */
export interface SellQuote extends QuoteBase { side: "sell"; minOut?: string; lsAmount?: string; waitS?: number }
export type StockQuote = BuyQuote | SellQuote;

export interface ConfirmAnswer {
  hash: string; side: "buy" | "sell"; ticker: string; order: Wire<BuyOrder> | Wire<SellOrder>; box: string; homeBox: string;
  lsSwapId: string; calls: SnCall[]; quote?: { expect: string; min: string; seconds: number; costs: QuoteCosts }; route?: string; lsDepository?: string;
  /** Layerswap's sequence number for the swap (checked against Layerswap's own record), its Starknet watchdog, and the
   *  risks the browser can't check (shown before signing). */
  lsSequence?: string | number | null; lsWatchdog?: string; risks?: string[];
  /** A buy's funding leg; absent = USDC direct (an older server). */
  funding?: FundingWire; fundingNote?: string;
  /** An instant buy: the vault the on-chain order names, its early-mint id, the firm price and shares, the slippage the
   *  backing order was built with (checked in stocksVerify.ts against the vaults this page ships). */
  instant?: { vault: string; orderId: string; firmPx6: string; shares: string; livePx6: string; expiresAt: number; slippageBps: number };
}

export interface OrderStep { state: string; at?: number; tx?: string; chain?: string; note?: string; label?: string }
/** An order as the page shows it (the server's routeBView). */
export interface OrderView {
  hash: string; side: "buy" | "sell"; ticker: string; box?: string; created?: number; lsSwapId?: string;
  quote?: { expect: string; min: string; seconds?: number; costs?: QuoteCosts };
  txs?: Record<string, string>; note?: string | null;
  /** The box's rescuePending() as the keeper last read it: a pending rescue request pauses the order (no fill, no
   *  refund) until the rescue runs or the guardian vetoes it; `note` then says so. */
  rescuePending: boolean;
  /** The rescue request on the box once the keeper confirmed it (rescue_requested / rescue_ready): `notBefore` = the
   *  earliest unix second it can run, `before` = the state a veto or a lapsed window returns the order to. */
  rescue: { notBefore: number | null; action: number | null; before: string } | null;
  /** A Layerswap rescue that ran (state rescue_ls, then rescued or refunded): the box's deposit transaction on Robinhood
   *  Chain, its Layerswap deposit id and USDG amount (raw, 6 dp), the user's swap and Layerswap's support page (only
   *  ever LS_SUPPORT_URL). Unknown = null, shown as "-". */
  lsRescue: LsRescueView | null;
  state: string; label?: string; final?: boolean; steps: OrderStep[]; showRow: boolean; receipt: string | null;
}

export interface StocksHealth { enabled?: boolean; deployed?: boolean; missing?: string[]; keeper?: boolean; live?: boolean;
  /** Stage 0: each lane's validator status in plain words ("-" = unknown, "Held: ..." = nothing is sent that way),
   *  whether each is fresh (null = unknown), and the notice when new orders are held (null = not held). */
  lanes?: { rhsn?: string; snrh?: string }; lanesOk?: { rhsn?: boolean | null; snrh?: boolean | null }; ordersHeld?: string | null; stage?: string;
  limits?: { buy?: { min?: number; max?: number }; sell?: { min?: number; max?: number } };
  /** The largest buy the funding leg carries right now (dollars), and each path's own maximum (null = off / unread). */
  buyMax?: number; buyVia?: { usdc: number | null; eth: number | null };
  /** When orders fill: "regular" (US session only), "extended" or "always" (24/7). Absent = regular. */
  hours?: string }

// ───────────────────────────── transport ─────────────────────────────

export class StocksApiError extends Error {
  readonly status: number;
  /** The answer's JSON beside `error` (e.g. a Layerswap rescue's `holding`); null = none. */
  readonly body: Record<string, unknown> | null;
  constructor(message: string, status: number, body: Record<string, unknown> | null = null) { super(message); this.status = status; this.body = body; }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(withBase(path), { cache: "no-store", ...init }).catch(() => null);
  if (!r) throw new StocksApiError("Couldn't reach STARKPad: check your connection and try again.", 0);
  const j = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok || !j) throw new StocksApiError(j?.error || (r.status === 404 ? "Stock trading isn't open on Starknet yet." : `Request failed (${r.status}).`), r.status, j && typeof j === "object" ? (j as Record<string, unknown>) : null);
  return j;
}
const post = <T>(body: Record<string, unknown>) =>
  call<T>(STOCKS_B_API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ───────────────────────────── the routes ─────────────────────────────

/** Live switch + health. §11.2's GET /config when the server has it, else the server's ?health=1. */
export async function stocksConfig(): Promise<StocksHealth> {
  try {
    return await call<StocksHealth>(`${STOCKS_B_API}/config`);
  } catch (e) {
    if (!(e instanceof StocksApiError) || e.status !== 404) throw e;
    return call<StocksHealth>(`${STOCKS_B_API}?health=1`);
  }
}
export const stocksHealthUrl = () => withBase(`${STOCKS_B_API}?health=1`);

/** Preview only (no Layerswap swap is created). `amount`: raw USDC (buy) or raw S- (sell). */
export const stocksQuote = (p: { side: "buy" | "sell"; ticker: string; amount: bigint; slippageBps?: number; snUser?: string | null; instant?: boolean }) =>
  post<StockQuote>({ action: "quote", side: p.side, ticker: p.ticker, amount: p.amount.toString(), ...(p.slippageBps ? { slippageBps: p.slippageBps } : {}), ...(p.snUser ? { snUser: p.snUser } : {}), ...(p.instant ? { instant: true } : {}) });

/** The order, its Layerswap swap (created once per salt), its box and the exact calls. Checked before signing. */
export const stocksConfirm = (p: { side: "buy" | "sell"; ticker: string; amount: bigint; snUser: string; salt: string; slippageBps?: number; ack?: boolean; path?: "usdc" | "eth"; instant?: boolean }) =>
  post<ConfirmAnswer>({ action: "confirm", side: p.side, ticker: p.ticker, amount: p.amount.toString(), snUser: p.snUser, salt: p.salt, ...(p.slippageBps ? { slippageBps: p.slippageBps } : {}), ...(p.ack ? { ack: true } : {}), ...(p.path ? { path: p.path } : {}), ...(p.instant ? { instant: true } : {}) });

/** Web audit M8: may this caller trade? Decided on the server (the region from the request's country, the access
 *  stage from the wallet); `reason` is the plain sentence to show when it is closed. */
export interface StocksAccess { ok: boolean; region: boolean; stage: "owner" | "holders" | "public"; reason: string | null }
export const stocksAccessUrl = (snUser?: string | null) => withBase(`${STOCKS_B_API}?access=1${snUser ? `&user=${encodeURIComponent(snUser)}` : ""}`);

/** A hint that the wallet sent it (the server reads Starknet itself). */
export const stocksSubmitted = (hash: string, snTx: string) => post<OrderView>({ action: "submitted", hash, snTx }).then(normalizeOrder);
/** The hint, sent until the server has it (audit H2: it used to be sent once and a lost one was never noticed). A
 *  refusal that another try can't change (a 4xx other than "slow down") ends it. The server finds a sale's burn on
 *  Starknet without the hint too; this only makes it sooner. */
export async function stocksSubmittedSure(hash: string, snTx: string, tries = 6, pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<OrderView> {
  for (let i = 0; ; i++) {
    try {
      return await stocksSubmitted(hash, snTx);
    } catch (e) {
      const final = e instanceof StocksApiError && e.status >= 400 && e.status < 500 && e.status !== 429;
      if (final || i + 1 >= tries) throw e;
      await pause(Math.min(30_000, 1_000 * 2 ** i));
    }
  }
}

/** One order's status timeline. */
export const stocksOrder = (hash: string) => call<unknown>(`${STOCKS_B_API}?order=${encodeURIComponent(hash)}`).then(normalizeOrder);
export const stocksOrderUrl = (hash: string) => withBase(`${STOCKS_B_API}?order=${encodeURIComponent(hash)}`);

/** A Starknet account's recent orders. */
export const stocksOrders = (snUser: string) => call<unknown>(`${STOCKS_B_API}?user=${encodeURIComponent(snUser)}`).then(normalizeOrders);
export const stocksOrdersUrl = (snUser: string) => withBase(`${STOCKS_B_API}?user=${encodeURIComponent(snUser)}`);

/** Move an order on now (idempotent). */
export const stocksTick = (hash: string) => post<unknown>({ action: "tick", hash }).then(normalizeOrder);

/** The Robinhood Chain -> Starknet lane as the server judged it (lib/starknet/stockRouteB.ts rhToSnLane). */
export interface RescueLane { looksDead: boolean; waiting: number; oldestWaitingMs: number | null; lastDeliveredAt: number | null; deadAfterMs: number | null }
/** GET /rescue's answer. `seq` = the rescue number the body must carry (checked by verifyRescue), `why` = why it is open
 *  now (after the deadline, or before it because deliveries to Starknet stalled), `runsAfter` = the earliest unix second
 *  it can run, `pending` = a request already waits for this box (the new one replaces it). Unknown = null. */
export interface RescueAnswer {
  hash: string; side: "buy" | "sell"; box: string; action: "pay" | "layerswap"; payTo: string; seq: string; fee: string; calls: SnCall[];
  why: "expired" | "lane_dead" | null; runsAfter: number | null; pending: boolean; lane: RescueLane | null;
  /** The safety delay of THIS action in seconds (the route's RESCUE_DELAY_EVM for pay, RESCUE_DELAY for Layerswap), and,
   *  when a request is already on the box, the second the chain says it can run (rescueOf(box).notBefore). Unknown = null. */
  delayS: number | null; pendingNotBefore: number | null;
  /** action=layerswap only: the swap the server made (checked by verifyLsRescue against Layerswap itself); else null. */
  layerswap: LsRescueOffer | null;
  /** What the browser can't check (the Layerswap refund address), shown before signing. */
  risks: string[];
}
/** GET /rescue?action=layerswap's swap. lsId / lsReceiver / lsAmount / lsExpiry go into the body exactly as sent (raw
 *  digits and hex); `sendBy` = the unix second the request must land by; receive6 / minReceive6 = Layerswap's quote
 *  (USDC, 6 dp). Unknown = null. */
export interface LsRescueOffer {
  swapId: string; lsId: string; lsReceiver: string; lsAmount: string; lsExpiry: string; sendBy: number | null;
  depository: string | null; receive6: string | null; minReceive6: string | null; unchecked: string[];
}
/** Where a Layerswap rescue's money is when there's nothing to sign (the 409 / 503 answer): the server's plain note,
 *  Layerswap's support page (only ever LS_SUPPORT_URL) and the swap id and transaction to give it. Unknown = null. */
export interface RescueHolding { where: string; note: string; support: string | null; swapId: string | null; tx: string | null }
/** A Layerswap rescue's record on the order (see OrderView.lsRescue). */
export interface LsRescueView { tx: string | null; lsId: string | null; amount: string | null; swapId: string | null; support: string | null }
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown, re: RegExp): string | null => (typeof v === "string" && re.test(v) ? v : null);
const DIGITS = /^\d{1,40}$/, SWAP_ID = /^[0-9a-zA-Z-]{8,80}$/;
const support = (v: unknown) => (v === LS_SUPPORT_URL ? LS_SUPPORT_URL : null);
function lsOfferOf(x: unknown): LsRescueOffer | null {
  if (!x || typeof x !== "object") return null;
  const l = x as Record<string, unknown>;
  const sendBy = num(l.sendBy);
  return {
    // kept exactly as sent (verifyLsRescue parses and refuses anything malformed)
    swapId: String(l.swapId ?? ""), lsId: String(l.lsId ?? ""), lsReceiver: String(l.lsReceiver ?? ""), lsAmount: String(l.lsAmount ?? ""), lsExpiry: String(l.lsExpiry ?? ""),
    sendBy: sendBy !== null && sendBy > 0 ? sendBy : null, depository: str(l.depository, /^0x[0-9a-fA-F]{40}$/),
    receive6: str(l.receive6, DIGITS), minReceive6: str(l.minReceive6, DIGITS),
    unchecked: Array.isArray(l.unchecked) ? l.unchecked.filter((u): u is string => typeof u === "string") : [],
  };
}
const pos = (v: unknown): number | null => { const n = num(v); return n !== null && n > 0 ? n : null; };
export function normalizeRescue(x: unknown): RescueAnswer {
  const o = (x ?? {}) as Record<string, unknown>;
  const l = o.lane && typeof o.lane === "object" ? (o.lane as Record<string, unknown>) : null;
  const runsAfter = num(o.runsAfter);
  return {
    hash: String(o.hash ?? ""), side: o.side === "sell" ? "sell" : "buy", box: String(o.box ?? ""), action: o.action === "layerswap" ? "layerswap" : "pay", payTo: String(o.payTo ?? ""),
    // kept as the exact digits the server sent (verifyRescue refuses anything else)
    seq: typeof o.seq === "string" || typeof o.seq === "number" ? String(o.seq) : "", fee: String(o.fee ?? ""),
    calls: Array.isArray(o.calls) ? (o.calls as SnCall[]) : [],
    why: o.why === "expired" || o.why === "lane_dead" ? o.why : null,
    runsAfter: runsAfter !== null && runsAfter > 0 ? runsAfter : null, pending: o.pending === true,
    delayS: pos(o.delayS), pendingNotBefore: pos(o.pendingNotBefore),
    lane: l ? { looksDead: l.looksDead === true, waiting: num(l.waiting) ?? 0, oldestWaitingMs: num(l.oldestWaitingMs), lastDeliveredAt: num(l.lastDeliveredAt), deadAfterMs: num(l.deadAfterMs) } : null,
    layerswap: o.action === "layerswap" ? lsOfferOf(o.layerswap) : null,
    risks: Array.isArray(o.risks) ? o.risks.filter((r): r is string => typeof r === "string" && r.trim() !== "") : [],
  };
}
export const stocksRescueUrl = (hash: string, payTo: string) =>
  `${STOCKS_B_API}/rescue/${encodeURIComponent(hash)}?${new URLSearchParams({ action: "pay", payTo })}`;
/** The rescue request that pays `payTo` on Robinhood Chain (PAY_TO_EVM, the only action served). A 409 carries the
 *  server's reason it isn't open yet (StocksApiError.status 409, message = the reason to show). */
const darkRescue = (e: unknown) => {
  if (e instanceof StocksApiError && e.status === 404 && /^not found\.?$/i.test(e.message)) {
    throw new StocksApiError("Rescue from this page isn't open yet. Your order is saved in this browser: keep it.", 404);
  }
  throw e;
};
export function stocksRescue(hash: string, payTo: string): Promise<RescueAnswer> {
  return call<unknown>(stocksRescueUrl(hash, payTo)).then(normalizeRescue, darkRescue);
}
export const stocksRescueLayerswapUrl = (hash: string) => `${STOCKS_B_API}/rescue/${encodeURIComponent(hash)}`;
/** The rescue request that sends the buy box's USDG to the user's own Starknet wallet through Layerswap, as USDC
 *  (action LAYERSWAP). When it can't run, the 409 / 503 rejects with StocksApiError; `rescueHolding` reads where the
 *  money is from it. Nothing in such an answer is ever signed. */
export function stocksRescueLayerswap(hash: string): Promise<RescueAnswer> {
  // audit L4: a POST (it creates the user's Layerswap swap; a GET must never do that)
  return call<unknown>(stocksRescueLayerswapUrl(hash), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "layerswap" }) }).then(normalizeRescue, darkRescue);
}
/** A Layerswap rescue's 409 / 503: the server's `holding` (where the money is, the note, the support page, the swap id
 *  and transaction), or, when there is none (Layerswap unreachable, not open yet), the server's reason as the note.
 *  null = not such an answer. */
export function rescueHolding(e: unknown): RescueHolding | null {
  if (!(e instanceof StocksApiError) || (e.status !== 409 && e.status !== 503)) return null;
  const h = e.body?.holding && typeof e.body.holding === "object" ? (e.body.holding as Record<string, unknown>) : null;
  const note = (typeof h?.note === "string" && h.note.trim()) || e.message;
  return {
    where: typeof h?.where === "string" ? h.where : "unknown", note, support: support(h?.support),
    swapId: str(h?.swapId, SWAP_ID), tx: str(h?.tx, /^0x[0-9a-fA-F]{1,64}$/),
  };
}

// ───────────────────────────── shape normalising (server view, raw order or §11.2 names) ─────────────────────────────

function rescueOf(x: unknown): OrderView["rescue"] {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  const nb = num(r.notBefore), act = num(r.action);
  return { notBefore: nb !== null && nb > 0 ? nb : null, action: act, before: typeof r.before === "string" ? r.before : "" };
}
function lsRescueOf(x: unknown): LsRescueView | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  return {
    tx: str(r.tx, /^0x[0-9a-fA-F]{64}$/), lsId: str(r.lsId, /^0x[0-9a-fA-F]{1,64}$/), amount: str(r.amount, DIGITS),
    swapId: str(r.swapId, SWAP_ID), support: support(r.support),
  };
}
/** The server's view has `steps`; a raw stored order has `history`; §11.2 calls the hash `orderHash`. */
export function normalizeOrder(x: unknown): OrderView {
  const o = (x ?? {}) as Record<string, unknown>;
  const steps = (Array.isArray(o.steps) ? o.steps : Array.isArray(o.history) ? o.history : []) as OrderStep[];
  const state = String(o.state ?? "");
  const receipts = (o.receipts ?? {}) as Record<string, string>;
  const receipt = typeof o.receipt === "string" ? o.receipt : receipts[state] ?? null;
  return {
    hash: String(o.hash ?? o.orderHash ?? ""), side: o.side === "sell" ? "sell" : "buy", ticker: String(o.ticker ?? ""),
    box: typeof o.box === "string" ? o.box : undefined, created: typeof o.created === "number" ? o.created : undefined,
    lsSwapId: typeof o.lsSwapId === "string" ? o.lsSwapId : (o.ls as { id?: string } | undefined)?.id,
    quote: o.quote as OrderView["quote"], txs: (o.txs ?? {}) as Record<string, string>, note: typeof o.note === "string" ? o.note : null,
    rescuePending: o.rescuePending === true, rescue: rescueOf(o.rescue), lsRescue: lsRescueOf(o.lsRescue), state, label: typeof o.label === "string" ? o.label : undefined, final: o.final === true, steps,
    // (a raw stored order has no showRow: the same rule the server applies, a row state WITH its receipt)
    showRow: typeof o.showRow === "boolean" ? o.showRow : ROW_STATES.has(state as RouteBState) && !!receipt, receipt,
  };
}
export function normalizeOrders(x: unknown): OrderView[] {
  const list = Array.isArray(x) ? x : ((x as { orders?: unknown[] } | null)?.orders ?? []);
  return list.map(normalizeOrder).filter((o) => /^0x[0-9a-fA-F]{64}$/.test(o.hash));
}

/** The stocks page's balances (USDC, S-USDG, every S- stock; one multicall, app/api/starknet/stock-balances): one URL
 *  per wallet, so the page and the trade box share one poll record. It starts with the page, so the trade box opens with
 *  balances already read and switching stocks costs nothing (owner 2026-12-14: "almost instantly"). */
export const STOCK_BALANCES_EVERY_MS = 8_000;
export const stocksBalancesUrl = (owner: string): string => withBase(`/api/starknet/stock-balances?owner=${owner}`);
/** The balances' order (owner 2026-12-15 "it still shows that i own the stock"): an answer read at an OLDER Starknet
 *  block than the one shown (a lagging node) is ignored, so a sold stock never comes back. One shared function, so
 *  every poller of the URL passes the same one. */
export const stockBalancesStamp = (d: unknown): number => { const b = Number((d as { block?: unknown } | null)?.block); return Number.isFinite(b) && b > 0 ? b : 0; };
