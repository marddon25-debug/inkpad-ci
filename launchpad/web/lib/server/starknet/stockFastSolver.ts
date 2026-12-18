import "server-only";
// STARKPad stocks fast lane (design S v2 §5): THE SOLVER'S STATE MACHINE, for buys and sells, on an injected SolverIo
// (live chains: stockFastLive.ts; tests and the simulator: in-memory chains).
//
// Rules this file keeps, each pinned by scripts/stock-fast-solver.test.mjs and scripts/stock-fast-sim.mjs:
//   - Truth is on chain. The job row is a hint for speed. Before EVERY send the intent is persisted; after a crash, a
//     lost transaction or a nonce error the state is recomputed from chain facts (the escrow's order state, the desk's
//     `done` flag and Bought event, the mailboxes' delivered flags, the sell box). A send is repeated only when the
//     chain says it did not happen, and every contract refuses a second one anyway.
//   - An order that doesn't match a quote this lane issued is IGNORED: nothing is ever sent for it (review M4).
//   - A quoted order that fails a later check is declined (inside the hourly decline cap) or left to expire; an
//     expired quoted order is refunded.
//   - `decline` re-reads the desk's `done` flag first: an order that has a purchase is completed, never declined, kill
//     switch or not (spec §5.6, U17).
//   - Buys act on pre-confirmed state up to $100 (seen on BOTH providers); above that the open must be accepted on L2.
//     A sell's stock is released only after the fill is accepted on L2, plus 6 blocks above $100.
//   - One unreleased sale per ticker, three in total, and only with release room (the guard's public part plus its
//     sale reserve: the settlement is a keeper-announced sale into the solver sell box, see stockFastAbi.ts).
//   - Logs are built from named fields only: no key, no signature, no validator metadata is ever stored or logged.
import { type Address, type Hex } from "viem";
import crypto from "node:crypto";
import { decodeMessage, messageId } from "../../multichain/starknetRelay";
import { RH_CHAIN_ID, SN_DOMAIN, USDG, cloneAddress, sellCallsB, sellFromWire, sellHash, sellToWire, snUser32, warpBody, type RouteBConfig, type SellOrder, type Wire } from "../../starknet/stockRouteB";
import type { LaneId } from "../../starknet/stockRouteBSafety";
import {
  FAST, bandProblem, buySpend, canonicalJson, fastStock, minStock, sellAmounts, sellGross, type FastConfig, type FastOrderView, type FastQuote, type FastSide, type FastStep, type FastStock, type RefPrice,
} from "../../starknet/stockFast";
import {
  ORDER_DECLINED, ORDER_FILLED, ORDER_NONE, ORDER_OPEN, ORDER_REFUNDED, SIDE_BUY, declineCall, fillBuyCalls, fillRevertCounts, fillSellCalls, hasOrderEvent, idBytes32, openedMatches, refundCall, tagOk,
  type Opened, type SnCall, type SnEventLike, type StoredOrder,
} from "../../starknet/stockFastAbi";
import { K, capsRelease, capsReserve, hourlyTake, setKill, type FastStore } from "./stockFastStore";
import { lossTripped, type LedgerEntry } from "./stockFastFloat";

// ───────────────────────────── the quote record (written by stockFastQuote.ts) ─────────────────────────────

export interface QuoteRecord extends FastQuote { feeBps: number; hmac: string; used: boolean; usedBy?: string }
/** The fields the HMAC covers: everything the solver later compares an order with. */
export const quoteSigned = (q: FastQuote & { feeBps: number }) => ({
  quoteId: q.quoteId, side: q.side, ticker: q.ticker, escrow: q.escrow, usdc: q.usdc, user: q.order.user, solver: q.order.solver, token: q.order.token,
  amountIn: q.order.amountIn, minOut: q.order.minOut, maxFeeBps: q.order.maxFeeBps, deadline: q.order.deadline, expected: q.expected, fee6: q.fee6,
  solverCost6: q.solverCost6, slippageBps: q.slippageBps, gross6: q.gross6 ?? "", feeBps: q.feeBps, issuedAt: q.issuedAt, expiresAt: q.expiresAt,
});
export const quoteHmac = (key: string, q: FastQuote & { feeBps: number }) => crypto.createHmac("sha256", key).update(canonicalJson(quoteSigned(q)), "utf8").digest("hex");
export function quoteHmacOk(key: string | null, q: QuoteRecord): boolean {
  if (!key || typeof q.hmac !== "string" || q.hmac.length !== 64) return false;
  const want = Buffer.from(quoteHmac(key, q), "hex"), got = Buffer.from(q.hmac, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ───────────────────────────── the job ─────────────────────────────

export type JobState =
  | "SEEN" | "IGNORED" | "DECLINING" | "DECLINE_SENT" | "DECLINED" | "LAPSING" | "REFUND_SENT" | "REFUNDED"
  | "ACCEPTED" | "RH_SENT" | "LOCKED" | "SIGNED" | "FILL_SENT" | "FILLED"
  | "STRANDED" | "UNWIND_PROCESS_SENT" | "UNWIND_BURN_SENT" | "UNWOUND"
  | "WAIT_FINAL" | "RELEASE_READY" | "HELD" | "SETTLE_SENT" | "SOLD" | "RETURN_DUE" | "MANUAL";
export const TERMINAL: ReadonlySet<JobState> = new Set(["IGNORED", "DECLINED", "REFUNDED", "UNWOUND", "SOLD"]);
/** Finished for the solver: a terminal state, and for an unwound buy also the user's refund on chain. */
export const jobDone = (j: Pick<FastJob, "state" | "userOutcome">) => TERMINAL.has(j.state) && !(j.state === "UNWOUND" && j.userOutcome === "pending");
/** States in which a sale's (or an unwind's) stock is not released yet: they hold release room. */
const UNRELEASED: ReadonlySet<JobState> = new Set(["ACCEPTED", "FILL_SENT", "WAIT_FINAL", "RELEASE_READY", "HELD", "SETTLE_SENT", "UNWIND_BURN_SENT", "RETURN_DUE"]);
const BUY_IN_FLIGHT: ReadonlySet<JobState> = new Set(["ACCEPTED", "RH_SENT", "LOCKED", "SIGNED", "FILL_SENT"]);
export interface Intent { action: string; chain: "sn" | "rh"; at: number; tx?: string; nonce?: number; tries: number }
export interface FastJob {
  id: string; side: FastSide; ticker: string; escrow: string; user: string; amountIn: string; minOut: string; feeBps: number; deadline: number; quoteId: string;
  state: JobState; seenAt: number; updatedAt: number; openTx: string | null;
  history: { state: JobState; at: number; tx?: string; chain?: "sn" | "rh"; note?: string }[];
  intent?: Intent;
  /** the user's side of it: nothing yet / paid or delivered / got the escrowed asset back */
  userOutcome: "pending" | "filled" | "refunded";
  /** the fill's success receipt is accepted on L2: the only case the page may show a trade row */
  landed: boolean;
  usd6: string;
  capReserved?: boolean; declineReason?: string; note?: string;
  buy?: { usdgIn: string; minStock?: string; rhTx?: string; locked?: string; got?: string; messageId?: string; message?: Hex; index?: number; fillTx?: string; booked?: boolean };
  sell?: { quotedGross: string; gross?: string; fillTx?: string };
  /** the settlement of a paid sell, or of a stranded buy's stock: a route-B SellOrder on the solver lane */
  settle?: { order: Wire<SellOrder>; box: Address; amount: string; burnTx?: string; burnBlock?: number; message?: Hex; index?: number; rhTx?: string; proceeds?: string; heldSince?: number };
  refund?: { at: number; tx?: string };
  fillTx?: string; refundTx?: string;
}
const B = (s: string | undefined | null) => BigInt(s ?? "0");

// ───────────────────────────── what the solver reads and sends ─────────────────────────────

export interface OpenedSeen { ev: Opened; escrow: string; tx: string | null }
export interface BoughtFact { tx: string; usdgIn: bigint; got: bigint; locked: bigint; messageId: Hex; message: Hex; index: number }
export interface SnTxView { status: "success" | "reverted" | null; accepted: boolean; block: number | null; reason?: string; events?: SnEventLike[] }
export interface SolverFlags { kill: string | null; buysOff: boolean; sellsOff: boolean; tickersOff: string[] }
export interface SolverIo {
  now(): number;
  store: FastStore;
  /** One structured line (the durable JSON-lines journal and the log). Named fields only. */
  log(row: Record<string, unknown>): void;
  alarm(a: { key: string; level: "page" | "warn" | "info"; text: string }): Promise<void>;
  /** A lease in the shared store: only one process steps an order at a time (false = another holds it). */
  lease(name: string, ttlMs: number): Promise<boolean>;
  unlease(name: string): Promise<void>;
  hmacKey(): string | null;
  // Starknet
  /** OrderOpened events naming this solver since the saved cursor (pre-confirmed tag), and the cursor to save once
   *  every one of them is persisted. */
  snOpened(): Promise<{ events: OpenedSeen[]; cursor: string | null }>;
  snCursorSave(cursor: string): Promise<void>;
  /** How many providers report this order's open at pre-confirmed (0, 1, 2), whether its transaction is accepted on
   *  L2 on both, and its block's timestamp (unix s; null = unknown). */
  snOpenStatus(escrow: string, id: string, tx: string | null): Promise<{ seenBy: number; accepted: boolean; blockTime: number | null }>;
  /** The escrow's stored order; `null` = the read failed (NOT "no such order": that is state 0). */
  snOrder(escrow: string, id: string, tag: "pre_confirmed" | "latest"): Promise<StoredOrder | null>;
  snTx(tx: string): Promise<SnTxView>;
  snHead(): Promise<{ number: number; time: number } | null>;
  snDelivered(messageId: Hex): Promise<boolean>;
  snSend(calls: SnCall[]): Promise<{ tx: string; nonce?: number }>;
  /** mailbox.process of a Robinhood message to its recipient (an unwind's mint to the solver account). */
  snProcess(metadata: Hex, message: Hex): Promise<{ tx: string; nonce?: number }>;
  /** The burn of `amount` of `sToken` into `box` by the solver or the escrow (a fill_sell or an unwind): its
   *  transaction, block, message and merkle index; null = none found. */
  /** `since` (ms): the earliest time the burn can have happened (the job's seenAt), which bounds the event search. */
  snBurn(p: { sToken: string; router: Address; box: Address; amount: bigint; tx?: string; escrow?: string; orderId?: string; since?: number }): Promise<{ tx: string; block: number | null; message: Hex; index: number } | null>;
  snBalances(): Promise<{ usdc6: bigint; strk: bigint } | null>;
  // Robinhood Chain
  rhDone(id: string): Promise<boolean>;
  rhBought(id: string): Promise<BoughtFact | null>;
  rhTx(tx: string): Promise<{ status: "success" | "reverted" | null }>;
  rhBuyAndLock(p: { id: string; stock: Address; usdgIn: bigint; minStock: bigint; route: Hex; snRecipient: string; value: bigint }): Promise<{ tx: string; nonce?: number }>;
  rhSettle(p: { metadata: Hex; message: Hex; order: SellOrder; route: Hex }): Promise<{ tx: string; nonce?: number }>;
  /** The solver sell box of `order`: sold yet, and for how much USDG. null = unreadable. */
  rhSettled(order: SellOrder, box: Address): Promise<{ sold: boolean; got: bigint | null } | null>;
  rhRoom(router: Address): Promise<{ available: bigint; availableSale: bigint; paused: boolean } | null>;
  rhBalances(): Promise<{ usdg6: bigint; eth: bigint } | null>;
  rhHypFee(router: Address): Promise<bigint | null>;
  // signatures (the metadata is used at once and never stored)
  rhToSnMetadata(message: Hex, index: number): Promise<Hex | null>;
  snToRhMetadata(message: Hex, index: number): Promise<Hex | null>;
  // market and gates
  kyber(tokenIn: Address, tokenOut: Address, amountIn: bigint, receiver: Address): Promise<{ data: Hex; out: bigint; at: number } | null>;
  reference(stock: FastStock): Promise<RefPrice | null>;
  lane(lane: LaneId): Promise<boolean>;
  /** Stage rule for `user` (owner allowlist / holders / public), re-checked by the solver. */
  stage(user: string): Promise<boolean>;
  flags(): Promise<SolverFlags>;
}
export interface SolverEnv { fast: FastConfig; b: RouteBConfig; usdc: string; snMailbox: string; by: string }

const INTENT_GRACE_MS = { rh: 8_000, sn: 20_000 } as const;
const REFUND_RETRY_MS = 30_000, FILL_GONE_MS = 60_000;
const nonceError = (e: unknown) => /nonce/i.test(String((e as Error)?.message ?? e));
const short = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].slice(0, 160);

function move(io: SolverIo, job: FastJob, state: JobState, extra: { tx?: string; chain?: "sn" | "rh"; note?: string } = {}) {
  if (job.state === state && !extra.tx && !extra.note) return;
  job.state = state; job.updatedAt = io.now();
  job.history.push({ state, at: job.updatedAt, ...extra });
  if (job.history.length > 60) job.history.splice(1, job.history.length - 60);
  if (extra.note) job.note = extra.note;
  io.log({ ev: "state", id: job.id, side: job.side, ticker: job.ticker, state, tx: extra.tx ?? null, chain: extra.chain ?? null, note: extra.note ?? null, usd6: job.usd6 });
}
const saveJob = (io: SolverIo, job: FastJob) => io.store.set(K.job(job.id), job);
export const loadJob = async (s: FastStore, id: string) => (await s.get<FastJob>(K.job(id))).v;

/** Persist the intent, THEN send. A nonce error drops the intent (the next pass recomputes from chain); any other
 *  failure keeps it (the next pass resolves it from chain before anything is sent again). */
async function sendOnce(io: SolverIo, job: FastJob, action: string, chain: "sn" | "rh", next: JobState, send: () => Promise<{ tx: string; nonce?: number }>): Promise<void> {
  job.intent = { action, chain, at: io.now(), tries: (job.intent?.action === action ? job.intent.tries : 0) + 1 };
  move(io, job, next, { chain, note: `sending ${action}` });
  await saveJob(io, job); // the write-ahead record: a crash from here on is resolved from chain
  try {
    const r = await send();
    job.intent.tx = r.tx; job.intent.nonce = r.nonce;
    io.log({ ev: "sent", id: job.id, action, chain, tx: r.tx, nonce: r.nonce ?? null });
  } catch (e) {
    io.log({ ev: "send_failed", id: job.id, action, chain, error: short(e), nonce_error: nonceError(e) });
    if (nonceError(e)) job.intent = { ...job.intent, at: 0 }; // resolved from chain on the next pass, no waiting
  }
  await saveJob(io, job);
}
type Resolved = "landed" | "reverted" | "pending" | "absent";
/** Where a persisted intent stands: by its receipt when there is a hash, else (or when the receipt is unknown for
 *  too long) by the chain fact the action would have created. */
async function resolve(io: SolverIo, job: FastJob, fact: () => Promise<boolean>): Promise<{ r: Resolved; reason?: string; events?: SnEventLike[]; accepted?: boolean; block?: number | null; foreign?: boolean }> {
  const it = job.intent;
  if (!it) return (await fact()) ? { r: "landed", foreign: true } : { r: "absent" };
  if (it.tx) {
    const t = it.chain === "sn" ? await io.snTx(it.tx).catch(() => null) : await io.rhTx(it.tx).then((x) => ({ ...x, accepted: x.status === "success", block: null as number | null, reason: undefined, events: undefined }), () => null);
    if (t?.status === "success") return { r: "landed", events: t.events, accepted: t.accepted, block: t.block };
    if (t?.status === "reverted") return (await fact().catch(() => false)) ? { r: "landed", foreign: true } : { r: "reverted", reason: t.reason };
  }
  if (await fact().catch(() => false)) return { r: "landed", foreign: true };
  return { r: io.now() - it.at < INTENT_GRACE_MS[it.chain] ? "pending" : "absent" };
}

// ───────────────────────────── ledger, caps, kill ─────────────────────────────

async function book(io: SolverIo, e: Omit<LedgerEntry, "at">) {
  const row: LedgerEntry = { ...e, at: io.now() };
  // one entry per (order, kind): a second process that resolves the same fact books nothing
  const all = await io.store.mutate<LedgerEntry[], LedgerEntry[] | null>(K.ledger, () => [], (cur) => { if (cur.some((x) => x.id === row.id && x.kind === row.kind)) return { result: null }; const next = [...cur.filter((x) => row.at - x.at < 86_400_000), row]; return { next, result: next }; });
  if (!all) return;
  io.log({ ev: "ledger", ...row });
  if (lossTripped(all, row.at)) await trip(io, "realised loss above the hourly limit");
}
async function trip(io: SolverIo, reason: string) {
  await setKill(io.store, reason, "solver", io.now()).catch(() => {});
  io.log({ ev: "kill", reason });
  await io.alarm({ key: "fast:kill", level: "page", text: `Fast lane kill switch set by the solver: ${reason}.` }).catch(() => {});
}
/** Three counted fill reverts in a row trip the switch; a fill that lands resets the count. */
async function fillReverted(io: SolverIo, reason: string | undefined) {
  if (!fillRevertCounts(reason)) { io.log({ ev: "fill_revert_uncounted", reason: (reason ?? "-").slice(0, 120) }); return; }
  const n = await io.store.mutate<number, number>(K.reverts, () => 0, (cur) => ({ next: cur + 1, result: cur + 1 })).catch(() => 0);
  if (n >= 3) await trip(io, "three fills in a row reverted");
}
const fillLanded = (io: SolverIo) => io.store.set(K.reverts, 0).catch(() => {});

// ───────────────────────────── admission (spec §5.3, checks 1 to 12) ─────────────────────────────

export interface Ctx { active: FastJob[]; flags: SolverFlags }
type Admit = { v: "ignore" | "decline" | "wait" | "lapse" | "accept"; reason: string; quote?: QuoteRecord; route?: { data: Hex; out: bigint; at: number }; stock?: FastStock };
const nowS = (io: SolverIo) => Math.floor(io.now() / 1000);

async function admit(io: SolverIo, env: SolverEnv, job: FastJob, ev: Opened | null, ctx: Ctx): Promise<Admit> {
  const stock = fastStock(env.fast, env.b, job.ticker);
  // 1. quote match: fails = IGNORED, never declined
  const q0 = await io.store.get<QuoteRecord>(K.quote(job.quoteId)).catch(() => ({ v: null, read: false }));
  if (!q0.read) { await io.alarm({ key: "fast:store", level: "page", text: "The fast lane solver can't read its store: orders wait and expire." }).catch(() => {}); return { v: "wait", reason: "store_unread" }; }
  const q = q0.v;
  if (!q || !stock) return { v: "ignore", reason: "no_quote" };
  if (!quoteHmacOk(io.hmacKey(), q)) return { v: "ignore", reason: "quote_hmac" };
  if (q.used && q.usedBy !== job.id) return { v: "ignore", reason: "quote_used" };
  const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
  if (q.side !== job.side || q.ticker !== job.ticker || !same(q.escrow, job.escrow) || !same(q.order.user, job.user) || !same(q.order.solver, env.fast.solverSn) || !same(q.order.token, stock.sToken)
    || q.order.amountIn !== job.amountIn || q.order.minOut !== job.minOut || q.order.deadline !== job.deadline) return { v: "ignore", reason: "quote_mismatch" };
  // the id the escrow keyed the order under must be the hash of exactly these fields with the quote's max fee
  if (ev && !openedMatches(job.escrow, ev, q.order.maxFeeBps)) return { v: "ignore", reason: "order_id_mismatch" };
  const usd6 = job.side === "buy" ? B(job.amountIn) : B(q.gross6);
  job.usd6 = String(usd6);
  const left = job.deadline - nowS(io);
  // how well the open is known: sells act on one provider; buys up to $100 need both; above that, accepted on L2
  const st = await io.snOpenStatus(job.escrow, job.id, job.openTx).catch(() => null);
  if (!st || st.seenBy === 0) return left < (job.side === "buy" ? FAST.buyStartS : FAST.sellMinS) ? { v: "lapse", reason: "open_not_seen" } : { v: "wait", reason: "open_not_seen" };
  const needAccepted = job.side === "buy" && (usd6 > FAST.preconfirmedMax6 || (st.seenBy < 2 && io.now() - job.seenAt > 2_000));
  const confirmed = job.side === "sell" ? true : needAccepted ? st.accepted : st.seenBy >= 2;
  // 2. opened no later than the quote's expiry (+ skew)
  if ((st.blockTime ?? nowS(io)) > Math.floor(q.expiresAt / 1000) + FAST.skewS) return { v: "decline", reason: "quote_expired", quote: q };
  // 3. the fee the escrow applied is the fee quoted
  if (job.feeBps !== q.feeBps) return { v: "decline", reason: "fee_changed", quote: q };
  // 4. stage
  if (!(await io.stage(job.user).catch(() => false))) return { v: "decline", reason: "stage", quote: q };
  // 5. kill switch, watchdog flags, caps, concurrency
  if (ctx.flags.kill) return { v: "decline", reason: "killed", quote: q };
  if ((job.side === "buy" ? ctx.flags.buysOff : ctx.flags.sellsOff) || ctx.flags.tickersOff.includes(job.ticker)) return { v: "decline", reason: "lane_off", quote: q };
  if (usd6 < FAST.minOrder6 || usd6 > FAST.orderCap6) return { v: "decline", reason: "size", quote: q };
  const others = ctx.active.filter((j) => j.id !== job.id);
  if (job.side === "buy") {
    const flying = others.filter((j) => j.side === "buy" && BUY_IN_FLIGHT.has(j.state));
    if (flying.length >= FAST.buysInFlight || flying.filter((j) => j.ticker === job.ticker).length >= FAST.buysPerTicker) return { v: "decline", reason: "busy", quote: q };
    if (!(await io.lane("rhsn").catch(() => false))) return { v: "decline", reason: "validators", quote: q };
  } else {
    const held = others.filter((j) => UNRELEASED.has(j.state) && j.settle);
    const pend = others.filter((j) => j.side === "sell" && UNRELEASED.has(j.state));
    const all = new Set([...held, ...pend].map((j) => j.id));
    if (all.size >= FAST.sellsUnreleased || [...held, ...pend].some((j) => j.ticker === job.ticker)) return { v: "decline", reason: "release_busy", quote: q };
    if (!(await io.lane("snrh").catch(() => false)) || !(await io.lane("rhsn").catch(() => false))) return { v: "decline", reason: "validators", quote: q };
  }
  // 9 / 11. time left
  if (left < (job.side === "buy" ? FAST.buyStartS : FAST.sellMinS)) return { v: "decline", reason: "late", quote: q };
  // 10. finality of the open
  if (!confirmed) return { v: "wait", reason: needAccepted ? "wait_accepted" : "wait_second_provider", quote: q };
  // 6, 7, 8. float, a route at most 2 s old, the oracle
  if (job.side === "buy") {
    const spend = buySpend(B(job.amountIn), job.feeBps).spend6;
    const bal = await io.rhBalances().catch(() => null);
    if (!bal || bal.usdg6 < spend + FAST.floatBuffer6) return { v: "decline", reason: "float", quote: q };
    const route = await io.kyber(USDG, stock.stock, spend, env.fast.desk).catch(() => null);
    if (!route || io.now() - route.at > FAST.routeMaxAgeMs) return { v: "decline", reason: "no_route", quote: q };
    const floorOut = (route.out * BigInt(10_000 - FAST.kyberFloorBps)) / 10_000n - (1n << 40n);
    if (floorOut < B(job.minOut)) return { v: "decline", reason: "price_moved", quote: q };
    const band = bandProblem({ side: "buy", usdg6: spend, tokens: route.out, decimals: stock.decimals, ref: await io.reference(stock).catch(() => null), now: io.now() });
    if (band) return { v: "decline", reason: band, quote: q };
    return { v: "accept", reason: "ok", quote: q, route, stock };
  }
  const amount = B(job.amountIn);
  const route = await io.kyber(stock.stock, USDG, amount, env.fast.solverRh).catch(() => null);
  if (!route || io.now() - route.at > FAST.routeMaxAgeMs) return { v: "decline", reason: "no_route", quote: q };
  const gross = sellGross({ quotedGross6: B(q.gross6), freshOut6: route.out, minOut6: B(job.minOut), feeBps: job.feeBps });
  if (gross === null) return { v: "decline", reason: "price_moved", quote: q };
  const bal = await io.snBalances().catch(() => null);
  if (!bal || bal.usdc6 < gross + FAST.floatBuffer6) return { v: "decline", reason: "float", quote: q };
  const band = bandProblem({ side: "sell", usdg6: route.out, tokens: amount, decimals: stock.decimals, ref: await io.reference(stock).catch(() => null), now: io.now() });
  if (band) return { v: "decline", reason: band, quote: q };
  // 9. release room: the sale reserve alone covers it, or public + reserve cover it with one maximum sale to spare
  const room = await io.rhRoom(stock.router).catch(() => null);
  if (!room || room.paused) return { v: "decline", reason: "release_room", quote: q };
  const margin = (amount * FAST.orderCap6) / (route.out > 0n ? route.out : 1n); // one maximum sale, in tokens, at this route's price
  if (!(room.availableSale >= amount || room.available + room.availableSale >= amount + margin)) return { v: "decline", reason: "release_room", quote: q };
  // 12. the session rule was the quote's; a sale accepted here settles inside the close window by construction
  return { v: "accept", reason: "ok", quote: q, route, stock };
}

// ───────────────────────────── the step ─────────────────────────────

const orderState = async (io: SolverIo, job: FastJob, tag: "pre_confirmed" | "latest" = "pre_confirmed") => io.snOrder(job.escrow, job.id, tag).catch(() => null);

/** Recompute a job's state from chain facts alone (start-up, a nonce error, a vanished transaction). */
export async function recompute(io: SolverIo, env: SolverEnv, job: FastJob): Promise<void> {
  const o = await orderState(io, job);
  if (!o) return; // unreadable: leave the job where it is
  job.intent = undefined;
  const bought = job.side === "buy" ? await io.rhBought(job.id).catch(() => undefined) : null;
  if (bought === undefined) return;
  if (bought) await noteBought(io, env, job, bought);
  const settling = !!job.settle?.burnTx || !!job.settle?.message;
  if (o.state === ORDER_FILLED) {
    job.userOutcome = "filled";
    if (job.side === "buy") { if (job.state !== "FILLED") move(io, job, "FILLED", { note: "recovered from chain" }); return; }
    if (!job.settle) { const st = fastStock(env.fast, env.b, job.ticker); if (st) buildSettle(io, env, job, st, B(job.amountIn), B(job.sell?.quotedGross ?? job.minOut)); }
    if (!job.settle) { move(io, job, "MANUAL", { note: "a filled sale has no settlement record: check the solver sell box by hand" }); return; }
    if (!TERMINAL.has(job.state) && !["WAIT_FINAL", "RELEASE_READY", "HELD", "SETTLE_SENT", "RETURN_DUE"].includes(job.state)) move(io, job, "WAIT_FINAL", { note: "recovered from chain" });
    return;
  }
  if (o.state === ORDER_REFUNDED || o.state === ORDER_DECLINED) {
    job.userOutcome = "refunded";
    if (bought && job.state !== "UNWOUND") { if (!settling && !["STRANDED", "UNWIND_PROCESS_SENT", "UNWIND_BURN_SENT"].includes(job.state)) move(io, job, "STRANDED", { note: "the order was refunded after the purchase" }); return; }
    if (!TERMINAL.has(job.state)) move(io, job, o.state === ORDER_DECLINED ? "DECLINED" : "REFUNDED", { note: "recovered from chain" });
    return;
  }
  if (o.state === ORDER_NONE) {
    if (bought) { if (!settling) move(io, job, "STRANDED", { note: "the open was dropped after the purchase" }); return; }
    if (job.state !== "SEEN") move(io, job, "SEEN", { note: "the open is not on chain (yet)" });
    return;
  }
  // OPEN
  if (bought) { if (!["LOCKED", "SIGNED", "STRANDED", "UNWIND_PROCESS_SENT", "UNWIND_BURN_SENT"].includes(job.state) && !settling) move(io, job, "LOCKED", { note: "recovered from chain" }); return; }
  if (job.side === "buy" && (await io.rhDone(job.id).catch(() => true))) return; // a purchase exists but its event isn't readable yet: wait
  if (!["SEEN", "DECLINING", "LAPSING"].includes(job.state)) move(io, job, "SEEN", { note: "nothing was sent: checks run again" });
}

/** Record the purchase (once) and check the lock is the one this order needs. */
async function noteBought(io: SolverIo, env: SolverEnv, job: FastJob, f: BoughtFact): Promise<boolean> {
  const stock = fastStock(env.fast, env.b, job.ticker);
  job.buy = { ...(job.buy ?? { usdgIn: String(f.usdgIn) }), rhTx: f.tx, locked: String(f.locked), got: String(f.got), messageId: f.messageId, message: f.message, index: f.index };
  let ok = false;
  try {
    const m = decodeMessage(f.message), w = warpBody(m.body);
    ok = !!stock && messageId(m).toLowerCase() === f.messageId.toLowerCase() && m.origin === RH_CHAIN_ID && m.destination === SN_DOMAIN && BigInt(m.sender) === BigInt(stock.router)
      && BigInt(m.recipient) === BigInt(stock.sToken) && !!w && BigInt(w.recipient) === BigInt(env.fast.solverSn) && w.amount === f.locked && tagOk(job.id, f.locked);
  } catch { ok = false; }
  if (!job.buy.booked) {
    job.buy.booked = true;
    await book(io, { id: job.id, kind: "buy_lock", usdc6: "0", usdg6: String(-f.usdgIn), result6: "0" });
  }
  if (!ok) { move(io, job, "MANUAL", { note: "the lock's message doesn't match this order: check by hand" }); await io.alarm({ key: `fast:lock:${job.id}`, level: "page", text: `Fast lane: the lock of order ${job.id} doesn't match its order.` }).catch(() => {}); }
  return ok;
}

/** Send the escrow's refund for an expired quoted order that is still OPEN (anyone may; the user is the only payee). */
async function refundIfDue(io: SolverIo, job: FastJob): Promise<void> {
  if (job.userOutcome !== "pending" || nowS(io) <= job.deadline + 2) return;
  const o = await orderState(io, job, "latest");
  if (!o) return;
  if (o.state === ORDER_REFUNDED || o.state === ORDER_DECLINED) { job.userOutcome = "refunded"; job.refundTx = job.refund?.tx ?? job.refundTx; io.log({ ev: "refunded", id: job.id, tx: job.refundTx ?? null }); return; }
  if (o.state !== ORDER_OPEN) return;
  if (job.refund && io.now() - job.refund.at < REFUND_RETRY_MS) return;
  job.refund = { at: io.now() };
  await saveJob(io, job);
  try { const r = await io.snSend([refundCall(job.escrow, job.id)]); job.refund.tx = r.tx; io.log({ ev: "sent", id: job.id, action: "refund", chain: "sn", tx: r.tx }); } catch (e) { io.log({ ev: "send_failed", id: job.id, action: "refund", chain: "sn", error: short(e) }); }
}

/** The settlement order of a paid sale or of a stranded buy's stock. DETERMINISTIC from the order (no randomness, no
 *  fresh price): two processes, or one process before and after a crash, always derive the same order and so the same
 *  box, which is the address the burn names. Its USDG floor is the dollars at stake less FAST.settleFloorBps. */
function buildSettle(io: SolverIo, env: SolverEnv, job: FastJob, stock: FastStock, amount: bigint, stake6: bigint) {
  // a sale ends a fixed time after the order's own deadline; an unwind (which can start late) at the end of the hour
  // after next, so that the burn is never sent into an order that has already ended
  const end = BigInt(job.side === "sell" ? job.deadline + FAST.settleTtlS : Math.ceil((nowS(io) + FAST.settleTtlS) / 3_600) * 3_600);
  const order: SellOrder = {
    snUser: snUser32(env.fast.solverSn), token: stock.stock, amount, minOut: (stake6 * BigInt(10_000 - FAST.settleFloorBps)) / 10_000n, keeperFee: 0n, feeBps: 0, deadline: end, lsId: idBytes32(job.id),
    lsReceiver: env.fast.solverRh, lsAmount: 0n, lsExpiry: end, lsAll: false, salt: idBytes32(job.id), lane: env.fast.sellLane,
  };
  job.settle = { order: sellToWire(order), box: cloneAddress(env.b.route, env.fast.sellImpl, sellHash(order)), amount: String(amount) };
}

/** Advance one order by at most one send. The caller holds the order's lease and saves the job afterwards. */
export async function stepJob(io: SolverIo, env: SolverEnv, job: FastJob, ev: Opened | null, ctx: Ctx): Promise<FastJob> {
  const stock = fastStock(env.fast, env.b, job.ticker);
  if (!stock) { if (!TERMINAL.has(job.state)) move(io, job, "IGNORED", { note: "ticker not on the fast lane" }); return job; }
  switch (job.state) {
    case "SEEN": {
      const a = await admit(io, env, job, ev, ctx);
      if (a.v === "ignore") { move(io, job, "IGNORED", { note: a.reason }); break; }
      if (a.v === "wait") { job.note = a.reason; break; }
      if (a.v === "lapse") { job.declineReason = a.reason; move(io, job, "LAPSING", { note: a.reason }); break; }
      if (a.v === "decline") { job.declineReason = a.reason; move(io, job, "DECLINING", { note: a.reason }); break; }
      // accepted: the quote is marked used by THIS order (atomic), cap room is reserved, then the journal is written
      const took = await io.store.mutate<QuoteRecord | null, boolean>(K.quote(job.quoteId), () => null, (cur) => (!cur || (cur.used && cur.usedBy !== job.id) ? { result: false } : cur.used ? { result: true } : { next: { ...cur, used: true, usedBy: job.id }, result: true })).catch(() => false);
      if (!took) { move(io, job, "IGNORED", { note: "quote_used" }); break; }
      const cap = await capsReserve(io.store, { at: io.now(), side: job.side, usd6: job.usd6, id: job.id }, FAST).catch(() => false);
      if (!cap) { job.declineReason = "caps"; move(io, job, "DECLINING", { note: "caps" }); break; }
      job.capReserved = true;
      if (job.side === "buy") job.buy = { usdgIn: String(buySpend(B(job.amountIn), job.feeBps).spend6) };
      else {
        const gross = sellGross({ quotedGross6: B(a.quote!.gross6), freshOut6: a.route!.out, minOut6: B(job.minOut), feeBps: job.feeBps })!;
        job.sell = { quotedGross: a.quote!.gross6 ?? "0", gross: String(gross) };
        // the settlement order is fixed BEFORE the fill: its box is the burn's Robinhood recipient
        buildSettle(io, env, job, stock, B(job.amountIn), B(a.quote!.gross6));
      }
      move(io, job, "ACCEPTED");
      await saveJob(io, job);
      return stepJob(io, env, job, ev, ctx); // act in the same pass: the route just fetched is the one that is fresh
    }
    case "ACCEPTED": {
      if (ctx.flags.kill) { job.declineReason = "killed"; move(io, job, "DECLINING", { note: "killed before anything was sent" }); break; }
      const o = await orderState(io, job);
      if (!o) break;
      if (o.state !== ORDER_OPEN) { await recompute(io, env, job); break; }
      const left = job.deadline - nowS(io);
      if (job.side === "buy") {
        if (await io.rhDone(job.id).catch(() => true)) { await recompute(io, env, job); break; }
        if (left < FAST.buyStartS) { job.declineReason = "late"; move(io, job, "DECLINING", { note: "late" }); break; }
        const usdgIn = B(job.buy!.usdgIn);
        const route = await io.kyber(USDG, stock.stock, usdgIn, env.fast.desk).catch(() => null);
        if (!route || io.now() - route.at > FAST.routeMaxAgeMs) { job.note = "no fresh route"; break; }
        const floor = minStock(B(job.minOut), route.out);
        if ((route.out * BigInt(10_000 - FAST.kyberFloorBps)) / 10_000n - (1n << 40n) < B(job.minOut)) { job.declineReason = "price_moved"; move(io, job, "DECLINING", { note: "price_moved" }); break; }
        const value = await io.rhHypFee(stock.router).catch(() => null);
        if (value === null) { job.note = "Hyperlane fee unread"; break; }
        job.buy!.minStock = String(floor);
        await sendOnce(io, job, "buyAndLock", "rh", "RH_SENT", () => io.rhBuyAndLock({ id: job.id, stock: stock.stock, usdgIn, minStock: floor, route: route.data, snRecipient: env.fast.solverSn, value }));
        break;
      }
      if (left < FAST.sellMinS) { move(io, job, "LAPSING", { note: "late" }); break; }
      const gross = B(job.sell!.gross);
      await sendOnce(io, job, "fill_sell", "sn", "FILL_SENT", () => io.snSend(fillSellCalls({ escrow: job.escrow, usdc: env.usdc, id: job.id, gross, rhRecipient: job.settle!.box })));
      break;
    }
    case "RH_SENT": {
      const r = await resolve(io, job, async () => !!(await io.rhBought(job.id)));
      if (r.r === "pending") break;
      if (r.r === "landed") {
        const f = await io.rhBought(job.id).catch(() => null);
        if (!f) break;
        job.intent = undefined;
        if (await noteBought(io, env, job, f)) move(io, job, "LOCKED", { tx: f.tx, chain: "rh" });
        break;
      }
      // reverted or never sent: nothing was spent. Only a `done` flag read as FALSE lets the order be declined.
      const done = await io.rhDone(job.id).catch(() => true);
      if (done) break;
      job.intent = undefined;
      if (r.r === "reverted") { job.declineReason = "buy_reverted"; move(io, job, "DECLINING", { note: "the purchase reverted: nothing was spent" }); }
      else move(io, job, "ACCEPTED", { note: "the purchase was not sent: trying again" });
      break;
    }
    case "LOCKED": {
      const o = await orderState(io, job);
      if (!o) break;
      if (o.state === ORDER_FILLED) { await recompute(io, env, job); break; }
      if (o.state !== ORDER_OPEN || job.deadline - nowS(io) < FAST.buyStopS) { move(io, job, "STRANDED", { note: o.state !== ORDER_OPEN ? "the order is no longer open" : "too late to fill" }); break; }
      const b = job.buy!;
      const delivered = await io.snDelivered(b.messageId as Hex).catch(() => false);
      const meta = delivered ? ("0x" as Hex) : await io.rhToSnMetadata(b.message!, b.index!).catch(() => null);
      if (!meta) break; // signatures not there yet
      move(io, job, "SIGNED");
      await sendOnce(io, job, "fill_buy", "sn", "FILL_SENT", () => io.snSend(fillBuyCalls({ escrow: job.escrow, sToken: stock.sToken, id: job.id, msgNonce: decodeMessage(b.message!).nonce, minted: B(b.locked), metadata: meta })));
      break;
    }
    case "SIGNED": { move(io, job, "LOCKED", { note: "fill not sent: signatures are read again" }); break; }
    case "FILL_SENT": {
      const r = await resolve(io, job, async () => (await io.snOrder(job.escrow, job.id, "pre_confirmed"))?.state === ORDER_FILLED);
      if (r.r === "pending") break;
      if (r.r === "landed") {
        const tx = r.foreign ? undefined : job.intent?.tx; // foreign: the fill is on chain, but not by the transaction this row knows
        if (r.events && !hasOrderEvent(r.events, job.escrow, job.side === "buy" ? "BuyFilled" : "SellFilled", job.id)) { io.log({ ev: "fill_event_missing", id: job.id }); }
        job.fillTx = tx ?? job.fillTx; job.userOutcome = "filled"; job.intent = undefined;
        await fillLanded(io);
        if (job.side === "buy") {
          job.buy!.fillTx = tx;
          const fee = (B(job.amountIn) * BigInt(job.feeBps)) / 10_000n;
          await book(io, { id: job.id, kind: "buy_fill", usdc6: String(B(job.amountIn) - fee), usdg6: "0", result6: String(B(job.amountIn) - fee - B(job.buy!.usdgIn)) });
          move(io, job, "FILLED", { tx, chain: "sn" });
        } else {
          job.sell!.fillTx = tx; if (job.settle && tx) job.settle.burnTx = tx;
          await book(io, { id: job.id, kind: "sell_fill", usdc6: String(-B(job.sell!.gross)), usdg6: "0", result6: "0" });
          move(io, job, "WAIT_FINAL", { tx, chain: "sn" });
        }
        break;
      }
      if (r.r === "reverted") await fillReverted(io, r.reason);
      job.intent = undefined;
      if (job.side === "buy") move(io, job, "LOCKED", { note: r.r === "reverted" ? "the fill reverted: reading the chain again" : "the fill was not sent: trying again" });
      else { if (job.capReserved && r.r === "reverted") { /* the room stays reserved while the order can still fill */ } move(io, job, "ACCEPTED", { note: r.r === "reverted" ? "the fill reverted: reading the chain again" : "the fill was not sent: trying again" }); }
      break;
    }
    case "FILLED": {
      // a buy is finished for the page only when its fill is accepted on L2: by its own receipt, or (when this row
      // doesn't hold the filling transaction) by the escrow's state at the latest ACCEPTED block
      if (job.landed) break;
      const t = job.fillTx ? await io.snTx(job.fillTx).catch(() => null) : null;
      if (t?.status === "success" && t.accepted) { job.landed = true; move(io, job, "FILLED", { tx: job.fillTx, chain: "sn", note: "accepted on L2" }); break; }
      if (t?.status === "success") break; // ours, not accepted yet
      const o = await orderState(io, job, "latest");
      if (!o) break;
      if (o.state === ORDER_FILLED) { if (!job.fillTx || t?.status === "reverted" || io.now() - job.updatedAt > 5_000) { job.landed = true; move(io, job, "FILLED", { chain: "sn", note: "accepted on L2 (read from the escrow)" }); } break; }
      if (io.now() - job.updatedAt > FILL_GONE_MS) { job.userOutcome = "pending"; job.fillTx = undefined; await recompute(io, env, job); }
      break;
    }
    case "DECLINING": {
      // never decline an order that has a purchase: the desk's flag is read at Robinhood latest right before
      if (job.side === "buy") { const done = await io.rhDone(job.id).catch(() => true); if (done) { await recompute(io, env, job); break; } }
      const o = await orderState(io, job);
      if (!o) break;
      if (o.state !== ORDER_OPEN) { await recompute(io, env, job); if (job.state === "DECLINING") move(io, job, "LAPSING", { note: "the open isn't on chain" }); break; }
      if (nowS(io) > job.deadline) { move(io, job, "LAPSING", { note: "past the deadline: refund" }); break; }
      if (!(await hourlyTake(io.store, K.declines, FAST.declinesPerHour, io.now()).catch(() => false))) { move(io, job, "LAPSING", { note: "decline cap reached: the order expires and is refunded" }); break; }
      await sendOnce(io, job, "decline", "sn", "DECLINE_SENT", () => io.snSend([declineCall(job.escrow, job.id)]));
      break;
    }
    case "DECLINE_SENT": {
      const r = await resolve(io, job, async () => { const s = (await io.snOrder(job.escrow, job.id, "pre_confirmed"))?.state; return s === ORDER_DECLINED || s === ORDER_REFUNDED; });
      if (r.r === "pending") break;
      const tx = job.intent?.tx; job.intent = undefined;
      if (r.r === "landed") { job.userOutcome = "refunded"; job.refundTx = tx; await finishUnfilled(io, job); move(io, job, "DECLINED", { tx, chain: "sn", note: job.declineReason }); await noteDecline(io, job); break; }
      move(io, job, "LAPSING", { note: "the decline did not land: the order expires and is refunded" });
      break;
    }
    case "LAPSING": {
      if (job.side === "buy" && (await io.rhDone(job.id).catch(() => true))) { await recompute(io, env, job); break; }
      if (nowS(io) <= job.deadline + 2) break;
      const o = await orderState(io, job, "latest");
      if (!o) break;
      if (o.state === ORDER_NONE) { await finishUnfilled(io, job); move(io, job, "IGNORED", { note: "the open never landed" }); break; }
      if (o.state !== ORDER_OPEN) { await recompute(io, env, job); break; }
      await sendOnce(io, job, "refund", "sn", "REFUND_SENT", () => io.snSend([refundCall(job.escrow, job.id)]));
      break;
    }
    case "REFUND_SENT": {
      const r = await resolve(io, job, async () => { const s = (await io.snOrder(job.escrow, job.id, "pre_confirmed"))?.state; return s === ORDER_REFUNDED || s === ORDER_DECLINED; });
      if (r.r === "pending") break;
      const tx = job.intent?.tx; job.intent = undefined;
      if (r.r === "landed") { job.userOutcome = "refunded"; job.refundTx = tx; await finishUnfilled(io, job); move(io, job, "REFUNDED", { tx, chain: "sn" }); break; }
      move(io, job, "LAPSING", { note: "the refund did not land: trying again" });
      break;
    }
    case "STRANDED": {
      // the purchase exists and the order can't be filled: the user is refunded, the stock is unwound
      await refundIfDue(io, job);
      const b = job.buy;
      if (!b?.message || !b.locked) { await recompute(io, env, job); break; }
      const o = await orderState(io, job);
      if (o?.state === ORDER_FILLED) { await recompute(io, env, job); break; }
      if (o?.state === ORDER_OPEN && job.deadline - nowS(io) >= FAST.buyStopS) { move(io, job, "LOCKED", { note: "the order is open again and in time" }); break; }
      if (!(await io.snDelivered(b.messageId as Hex).catch(() => false))) {
        const meta = await io.rhToSnMetadata(b.message, b.index!).catch(() => null);
        if (!meta) break;
        await sendOnce(io, job, "unwind_process", "sn", "UNWIND_PROCESS_SENT", () => io.snProcess(meta, b.message!));
        break;
      }
      if (!job.settle) buildSettle(io, env, job, stock, B(b.locked), B(b.usdgIn));
      const s = job.settle!;
      await sendOnce(io, job, "unwind_burn", "sn", "UNWIND_BURN_SENT", () => io.snSend(sellCallsB({ sToken: stock.sToken, box: s.box, amount: B(s.amount), zeroFeeHook: env.b.zeroFeeHook }) as SnCall[]));
      break;
    }
    case "UNWIND_PROCESS_SENT": {
      await refundIfDue(io, job);
      const r = await resolve(io, job, () => io.snDelivered(job.buy!.messageId as Hex));
      if (r.r === "pending") break;
      job.intent = undefined;
      move(io, job, "STRANDED", { note: r.r === "landed" ? "the mint is at the solver account" : "the delivery did not land: trying again" });
      break;
    }
    case "UNWIND_BURN_SENT": {
      await refundIfDue(io, job);
      const s = job.settle!;
      const burn = await io.snBurn({ sToken: stock.sToken, router: stock.router, box: s.box, amount: B(s.amount), tx: job.intent?.tx }).catch(() => null);
      if (burn) { s.burnTx = burn.tx; s.burnBlock = burn.block ?? undefined; s.message = burn.message; s.index = burn.index; job.intent = undefined; move(io, job, "WAIT_FINAL", { tx: burn.tx, chain: "sn" }); break; }
      const r = await resolve(io, job, async () => false);
      if (r.r === "pending" || r.r === "landed") break;
      job.intent = undefined;
      move(io, job, "STRANDED", { note: "the unwind burn did not land: trying again" });
      break;
    }
    case "WAIT_FINAL": {
      if (job.side === "buy") await refundIfDue(io, job);
      const s = job.settle!;
      if (!s.message || s.index === undefined) {
        const burn = await io.snBurn({ sToken: stock.sToken, router: stock.router, box: s.box, amount: B(s.amount), tx: s.burnTx, escrow: job.escrow, orderId: job.id, since: job.seenAt }).catch(() => null);
        if (!burn) {
          if (io.now() - job.updatedAt > FAST.heldAlarmS * 1000) await io.alarm({ key: `fast:burn:${job.id}`, level: "page", text: `Fast lane: the burn of order ${job.id} (${job.ticker}) can't be found on Starknet; its release waits.` }).catch(() => {});
          // the fill that carried the burn is gone (a dropped block): back to the chain's word
          if (io.now() - job.updatedAt > FILL_GONE_MS) { const o = await orderState(io, job, "latest"); if (o && o.state !== ORDER_FILLED && job.side === "sell") { job.userOutcome = "pending"; job.settle = undefined; await recompute(io, env, job); } }
          break;
        }
        s.burnTx = burn.tx; s.burnBlock = burn.block ?? undefined; s.message = burn.message; s.index = burn.index;
      }
      const t = await io.snTx(s.burnTx!).catch(() => null);
      if (!t || t.status !== "success" || !t.accepted) {
        if (t?.status === "reverted" || (io.now() - job.updatedAt > FILL_GONE_MS && t?.status === null)) { const o = await orderState(io, job, "latest"); if (o && o.state !== ORDER_FILLED && job.side === "sell") { job.userOutcome = "pending"; job.settle = { ...s, message: undefined, index: undefined, burnTx: undefined }; await recompute(io, env, job); } }
        break;
      }
      if (job.side === "sell" && !job.landed) { job.landed = true; io.log({ ev: "landed", id: job.id, tx: s.burnTx }); }
      const block = t.block ?? s.burnBlock ?? null;
      if (B(job.usd6) > FAST.preconfirmedMax6) {
        const head = await io.snHead().catch(() => null);
        if (!head || block === null || head.number < block + FAST.finalBlocks) break;
      }
      move(io, job, "RELEASE_READY");
      break;
    }
    case "RELEASE_READY":
    case "HELD": {
      if (job.side === "buy") await refundIfDue(io, job);
      const s = job.settle!, order = sellFromWire(s.order);
      const done = await io.rhSettled(order, s.box).catch(() => null);
      if (done?.sold) { await sold(io, job, done.got); break; }
      const hold = async (note: string) => {
        s.heldSince ??= io.now();
        if (job.state !== "HELD" || job.note !== note) move(io, job, "HELD", { note });
        if (io.now() - s.heldSince > FAST.heldAlarmS * 1000) await io.alarm({ key: `fast:held:${job.id}`, level: "warn", text: `Fast lane: the release of order ${job.id} (${job.ticker}) has been held for over ${FAST.heldAlarmS} s: ${note}.` }).catch(() => {});
      };
      if (BigInt(nowS(io)) + 15n > order.deadline) { move(io, job, "RETURN_DUE", { note: "the sale window is over: the stock returns to the solver's Starknet account as S- tokens" }); await io.alarm({ key: `fast:return:${job.id}`, level: "page", text: `Fast lane: order ${job.id} (${job.ticker}) was not sold in time; its stock goes back as S- tokens (returnSell).` }).catch(() => {}); break; }
      const room = await io.rhRoom(stock.router).catch(() => null);
      if (!room) break;
      if (room.paused) { await hold("releases are paused"); break; }
      if (room.available + room.availableSale < B(s.amount)) { await hold("waiting for release room"); break; }
      const route = await io.kyber(stock.stock, USDG, B(s.amount), s.box).catch(() => null);
      if (!route || io.now() - route.at > FAST.routeMaxAgeMs) break;
      if ((route.out * BigInt(10_000 - FAST.kyberFloorBps)) / 10_000n < order.minOut) { await hold("the price is under the sale's floor"); break; }
      const meta = await io.snToRhMetadata(s.message!, s.index!).catch(() => null);
      if (!meta) break; // Starknet validators haven't signed yet
      await sendOnce(io, job, "settle", "rh", "SETTLE_SENT", () => io.rhSettle({ metadata: meta, message: s.message!, order, route: route.data }));
      break;
    }
    case "SETTLE_SENT": {
      if (job.side === "buy") await refundIfDue(io, job);
      const s = job.settle!, order = sellFromWire(s.order);
      const r = await resolve(io, job, async () => !!(await io.rhSettled(order, s.box))?.sold);
      if (r.r === "pending") break;
      if (r.r === "landed") { s.rhTx = job.intent?.tx; const d = await io.rhSettled(order, s.box).catch(() => null); if (!d?.sold) break; await sold(io, job, d.got); break; }
      job.intent = undefined;
      move(io, job, "RELEASE_READY", { note: r.r === "reverted" ? "the sale reverted (room or price): trying again" : "the sale was not sent: trying again" });
      break;
    }
    // an unwind can finish before the order's deadline: the row stays until the user's refund is on chain
    case "RETURN_DUE": case "MANUAL": case "UNWOUND": { if (job.side === "buy") await refundIfDue(io, job); break; }
    default: break;
  }
  return job;
}

async function sold(io: SolverIo, job: FastJob, got: bigint | null) {
  const s = job.settle!;
  s.proceeds = got === null ? undefined : String(got);
  job.intent = undefined;
  const proceeds = got ?? 0n;
  if (job.side === "sell") await book(io, { id: job.id, kind: "sell_sold", usdc6: "0", usdg6: String(proceeds), result6: String(proceeds - B(job.sell?.gross)), ...(got === null ? { note: "proceeds unread" } : {}) });
  else await book(io, { id: job.id, kind: "unwind", usdc6: "0", usdg6: String(proceeds), result6: String(proceeds - B(job.buy?.usdgIn)), ...(got === null ? { note: "proceeds unread" } : {}) });
  move(io, job, job.side === "sell" ? "SOLD" : "UNWOUND", { tx: s.rhTx, chain: "rh" });
}
/** An order that ends with nothing sent for it gives its cap room back. */
async function finishUnfilled(io: SolverIo, job: FastJob) { if (job.capReserved) { await capsRelease(io.store, job.id).catch(() => {}); job.capReserved = false; } }
/** A quoted order that ended in a decline counts against its address (spec §6.6: three an hour close the lane to it). */
async function noteDecline(io: SolverIo, job: FastJob) {
  await io.store.mutate<{ q: number[]; d: number[]; open: { id: string; until: number }[] }, void>(K.rl(job.user), () => ({ q: [], d: [], open: [] }), (cur) => ({ next: { ...cur, d: [...(cur.d ?? []).filter((t) => io.now() - t < 3_600_000), io.now()] }, result: undefined })).catch(() => {});
}

// ───────────────────────────── one pass over every order ─────────────────────────────

export function newJob(io: SolverIo, env: SolverEnv, s: OpenedSeen): FastJob | null {
  const o = s.ev.order;
  const ticker = Object.keys(env.fast.tickers).find((t) => { const st = fastStock(env.fast, env.b, t); return !!st && BigInt(st.sToken) === BigInt(o.token) && BigInt(st.escrow) === BigInt(s.escrow); });
  if (!ticker) return null;
  const now = io.now();
  return {
    id: s.ev.id, side: o.side === SIDE_BUY ? "buy" : "sell", ticker, escrow: s.escrow, user: o.user, amountIn: String(o.amountIn), minOut: String(o.minOut), feeBps: s.ev.feeBps, deadline: Number(o.deadline),
    quoteId: o.quoteId, state: "SEEN", seenAt: now, updatedAt: now, openTx: s.tx, history: [{ state: "SEEN", at: now }], userOutcome: "pending", landed: false, usd6: "0",
  };
}
const JOB_LEASE_MS = 30_000;
export interface PassResult { seen: number; stepped: number; active: number }
/** Read new opens, then step every unfinished order once. Safe to run from two processes: an order is stepped only
 *  under its lease, from the row in the shared store, and every send is one the chain refuses to take twice. */
export async function solverPass(io: SolverIo, env: SolverEnv): Promise<PassResult> {
  const flags = await io.flags().catch((): SolverFlags => ({ kill: "the flags couldn't be read", buysOff: true, sellsOff: true, tickersOff: [] }));
  const opened = await io.snOpened().catch(() => null);
  const events = new Map<string, Opened>();
  let seen = 0;
  if (opened) {
    let persisted = true;
    for (const s of opened.events) {
      if (BigInt(s.ev.order.solver) !== BigInt(env.fast.solverSn)) continue; // not ours: never touched
      events.set(s.ev.id, s.ev);
      const fresh = newJob(io, env, s);
      if (!fresh) continue;
      try {
        const made = await io.store.mutate<FastJob | null, boolean>(K.job(fresh.id), () => null, (cur) => (cur ? { result: false } : { next: fresh, result: true }));
        await io.store.mutate<string[], void>(K.active, () => [], (cur) => (cur.includes(fresh.id) ? { result: undefined } : { next: [...cur, fresh.id], result: undefined }));
        if (made) { seen++; io.log({ ev: "seen", id: fresh.id, side: fresh.side, ticker: fresh.ticker, amountIn: fresh.amountIn, minOut: fresh.minOut, deadline: fresh.deadline, quoteId: fresh.quoteId, tx: fresh.openTx }); }
      } catch { persisted = false; }
    }
    if (persisted && opened.cursor) await io.snCursorSave(opened.cursor).catch(() => {});
  }
  const ids = (await io.store.get<string[]>(K.active).catch(() => ({ v: null, read: false }))).v ?? [];
  const jobs: FastJob[] = [];
  for (const id of ids) { const j = await loadJob(io.store, id).catch(() => null); if (j) jobs.push(j); }
  let stepped = 0;
  for (let i = 0; i < jobs.length; i++) {
    const id = jobs[i].id, lease = `job:${BigInt(id).toString(16)}`;
    if (!(await io.lease(lease, JOB_LEASE_MS).catch(() => false))) continue;
    try {
      const job = (await loadJob(io.store, id)) ?? jobs[i]; // the row as the store has it NOW (another process may have moved it)
      jobs[i] = job;
      if (!jobDone(job)) {
        await stepJob(io, env, job, events.get(id) ?? null, { active: jobs, flags }).catch((e) => { io.log({ ev: "step_failed", id, state: job.state, error: short(e) }); });
        await saveJob(io, job);
        stepped++;
      }
      // a finished order leaves the active list once the page can no longer be waiting on it
      const done = jobDone(job) || (job.state === "FILLED" && job.landed);
      if (done) await io.store.mutate<string[], void>(K.active, () => [], (cur) => ({ next: cur.filter((x) => x !== id), result: undefined })).catch(() => {});
    } catch (e) { io.log({ ev: "step_failed", id, error: short(e) }); } finally { await io.unlease(lease).catch(() => {}); }
  }
  return { seen, stepped, active: jobs.filter((j) => !jobDone(j) && !(j.state === "FILLED" && j.landed)).length };
}

/** What the heartbeat says is in flight (the quote API reads it instead of the chain). */
export function inFlight(jobs: readonly FastJob[]) {
  const buysByTicker: Record<string, number> = {}, sellsByTicker: Record<string, number> = {};
  let buys = 0, sells = 0;
  for (const j of jobs) {
    if (j.side === "buy" && BUY_IN_FLIGHT.has(j.state)) { buys++; buysByTicker[j.ticker] = (buysByTicker[j.ticker] ?? 0) + 1; }
    if (UNRELEASED.has(j.state) && (j.side === "sell" || j.settle)) { sells++; sellsByTicker[j.ticker] = (sellsByTicker[j.ticker] ?? 0) + 1; }
  }
  return { buysInFlight: buys, buysByTicker, sellsUnreleased: sells, sellsByTicker };
}
/** Dollars that sends still in flight may already have taken from each side (the ledger books them when they land). */
export function pendingOut(jobs: readonly FastJob[]): { sn6: bigint; rh6: bigint } {
  let sn6 = 0n, rh6 = 0n;
  for (const j of jobs) {
    if (j.state === "RH_SENT") rh6 += B(j.buy?.usdgIn);
    if (j.state === "FILL_SENT" && j.side === "sell") sn6 += B(j.sell?.gross);
  }
  return { sn6, rh6 };
}

// ───────────────────────────── the order as the page sees it ─────────────────────────────

const STEP_OF: Partial<Record<JobState, FastStep>> = {
  SEEN: "opened", ACCEPTED: "opened", RH_SENT: "buying", LOCKED: "proving", SIGNED: "proving", DECLINING: "refunding", DECLINE_SENT: "refunding", LAPSING: "refunding", REFUND_SENT: "refunding",
  DECLINED: "refunded", REFUNDED: "refunded", IGNORED: "refunding",
};
export function jobView(job: FastJob): FastOrderView {
  let step: FastStep = STEP_OF[job.state] ?? "unknown";
  if (job.state === "FILL_SENT") step = job.side === "buy" ? "proving" : "paying";
  if (job.userOutcome === "filled") step = job.landed ? "delivered" : job.side === "buy" ? "proving" : "paying";
  else if (job.userOutcome === "refunded") step = "refunded";
  else if (["STRANDED", "UNWIND_PROCESS_SENT", "UNWIND_BURN_SENT", "WAIT_FINAL", "RELEASE_READY", "HELD", "SETTLE_SENT", "UNWOUND", "RETURN_DUE", "MANUAL"].includes(job.state) && job.side === "buy") step = "refunding";
  const refund = step === "refunded" ? "done" : step === "refunding" ? "pending" : "none";
  const showRow = job.userOutcome === "filled" && job.landed;
  return {
    id: job.id, side: job.side, ticker: job.ticker, step, final: showRow || step === "refunded", showRow, refund, deadline: job.deadline, openTx: job.openTx, fillTx: job.fillTx ?? null,
    refundTx: job.refundTx ?? job.refund?.tx ?? null, amountIn: job.amountIn, minOut: job.minOut,
    received: showRow ? (job.side === "buy" ? job.buy?.locked ?? null : job.sell?.gross ? String(B(job.sell.gross) - (B(job.sell.gross) * BigInt(job.feeBps)) / 10_000n) : null) : null,
    note: step === "refunding" ? "Your order could not be filled. Your funds come back automatically after its deadline; you can also send the refund yourself then." : null, at: job.updatedAt,
  };
}
