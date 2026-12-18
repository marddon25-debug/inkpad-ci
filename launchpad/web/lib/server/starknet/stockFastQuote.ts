import "server-only";
// STARKPad stocks fast lane (design S v2 §6): the quote and order-status logic behind /api/starknet/stock-fast, on
// injected QuoteDeps (live: stockFastLive.ts; tests: mocks). The rule of this file: NEVER a fast quote unless every
// gate says yes (flags, region and stage, limits, kill switch, solver heartbeat, watchdog row, clock, session, the
// escrow's own state, the user's balance, a fresh route, the price band, float, gas, validator freshness, release
// room, caps). Anything unread is a refusal. A refusal names its reason and says whether the standard route can take
// the order instead.
import crypto from "node:crypto";
import { hash } from "starknet";
import type { Address } from "viem";
import { USDG, type RouteBConfig } from "../../starknet/stockRouteB";
import type { LaneId } from "../../starknet/stockRouteBSafety";
import {
  FAST, bandProblem, buyMinOut, buySpend, fastEta, fastStock, reasonText, busyText, sellAmounts, sessionProblem, slippageOk, etaText, refundWithinS,
  type FastConfig, type FastOrderView, type FastQuote, type FastSide, type FastStock, type RefPrice,
} from "../../starknet/stockFast";
import { SIDE_BUY, SIDE_SELL } from "../../starknet/stockFastAbi";
import { K, capsAllow, type CapRow, type FastBeat, type FastStore, type FastWatchRow, type KillRow } from "./stockFastStore";
import { jobView, quoteHmac, type FastJob, type QuoteRecord } from "./stockFastSolver";

export interface EscrowView { paused: boolean; maxOrder6: bigint; feeBps: number; listed: boolean; enabled: boolean; usdc: string }
export interface QuoteDeps {
  now(): number;
  store: FastStore;
  /** STARKNET_STOCK_FAST=1 and both pinned files filled. */
  env(): { fast: FastConfig; b: RouteBConfig; usdc: string } | null;
  hmacKey(): string | null;
  /** 128 random bits as 0x-hex. */
  salt(): string;
  /** Region and stage for this caller (route B's guard): null = allowed, else the plain reason. */
  access(user: string): Promise<string | null>;
  /** Can the standard route take a new order on this side now? null = yes, else its reason. */
  standard(side: FastSide): Promise<string | null>;
  /** A daily-salted hash of the caller's IP (memory only). */
  ipKey(): string;
  snHeadTime(): Promise<number | null>;
  escrow(stock: FastStock, user: string): Promise<EscrowView | null>;
  balance(token: string, user: string): Promise<bigint | null>;
  kyber(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<{ out: bigint; at: number } | null>;
  reference(stock: FastStock): Promise<RefPrice | null>;
  lane(lane: LaneId): Promise<boolean>;
  rhRoom(router: Address): Promise<{ available: bigint; availableSale: bigint; paused: boolean } | null>;
}

export type QuoteAnswer =
  | { lane: "fast"; quote: FastQuote; eta: { text: string; landedS: number; tailS: number; refundWithinS: number }; feeBps: number }
  | { lane: "standard" | "none"; reason: string; text: string; retryAfterS: number | null; standardReason?: string | null };

// per-IP counters: memory only, keyed by a hash the caller already salted for the day
const ipHits = new Map<string, number[]>();
export const resetQuoteLimits = () => ipHits.clear();
function ipAllow(key: string, now: number): boolean {
  const live = (ipHits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (live.length >= FAST.quotes.perIpMinute) { ipHits.set(key, live); return false; }
  live.push(now); ipHits.set(key, live);
  if (ipHits.size > 20_000) ipHits.delete(ipHits.keys().next().value!);
  return true;
}
let daySalt = { day: -1, salt: "" };
/** sha256(daily salt + ip): the IP itself is never stored, and yesterday's hashes mean nothing today. */
export function ipHash(ip: string, now = Date.now()): string {
  const day = Math.floor(now / 86_400_000);
  if (daySalt.day !== day) daySalt = { day, salt: crypto.randomBytes(16).toString("hex") };
  return crypto.createHash("sha256").update(daySalt.salt + "|" + ip).digest("hex").slice(0, 32);
}
interface RlRow { q: number[]; d: number[]; open: { id: string; until: number }[] }
const emptyRl = (): RlRow => ({ q: [], d: [], open: [] });

const felt = (s: unknown): string | null => { try { if (typeof s !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(s)) return null; const v = BigInt(s); return v > 0n && v < 2n ** 251n ? "0x" + v.toString(16) : null; } catch { return null; } };
const uint = (s: unknown): bigint | null => (typeof s === "string" && /^[0-9]{1,40}$/.test(s) ? BigInt(s) : null);
const bad = (m: string) => Object.assign(new Error(m), { status: 400, expose: true });
const lim = { hourlyCap6: FAST.hourlyCap6, dailyCap6: FAST.dailyCap6, fillsPerHour: FAST.fillsPerHour, fillsPerDay: FAST.fillsPerDay };

/** The quote id (spec §6.2): poseidon over the order's fields and a 128-bit salt. */
export const quoteIdOf = (p: { side: FastSide; user: string; solver: string; token: string; amountIn: bigint; minOut: bigint; maxFeeBps: number; deadline: number; salt: string }) =>
  "0x" + BigInt(hash.computePoseidonHashOnElements([p.side === "buy" ? SIDE_BUY : SIDE_SELL, p.user, p.solver, p.token, p.amountIn, p.minOut, p.maxFeeBps, p.deadline, p.salt].map((x) => "0x" + BigInt(x).toString(16)))).toString(16);

export async function fastQuote(d: QuoteDeps, body: { side?: unknown; ticker?: unknown; user?: unknown; amount?: unknown; slippageBps?: unknown }): Promise<QuoteAnswer> {
  const side = body.side === "buy" || body.side === "sell" ? (body.side as FastSide) : null;
  const user = felt(body.user), amount = uint(body.amount);
  const slippage = body.slippageBps === undefined ? FAST.slippage.def : body.slippageBps;
  if (!side || !user || amount === null || amount <= 0n || typeof body.ticker !== "string" || !slippageOk(slippage)) throw bad("That fast-lane quote request isn't valid.");
  const now = d.now();
  let standardReason: string | null | undefined;
  const no = async (reason: string, o: { retryAfterS?: number | null; text?: string; standard?: boolean } = {}): Promise<QuoteAnswer> => {
    if (o.standard !== false && standardReason === undefined) standardReason = await d.standard(side).catch(() => "unread");
    const std = o.standard !== false && standardReason === null;
    return { lane: std ? "standard" : "none", reason, text: o.text ?? reasonText(reason), retryAfterS: o.retryAfterS ?? null, standardReason: o.standard === false ? undefined : standardReason };
  };
  const env = d.env();
  if (!env) return no("off");
  const stock = fastStock(env.fast, env.b, body.ticker);
  if (!stock) return no("token_off");
  // region and stage: closed to this caller on every lane
  const closed = await d.access(user).catch(() => "STARKPad couldn't check access right now.");
  if (closed) return no("access", { text: closed, standard: false });
  // limits: per IP (memory), per address (store)
  if (!ipAllow(d.ipKey(), now)) return no("rate", { retryAfterS: 60 });
  let rl: { ok: true } | { ok: false; reason: string; retry: number };
  try {
    rl = await d.store.mutate<RlRow, { ok: true } | { ok: false; reason: string; retry: number }>(K.rl(user), emptyRl, (cur) => {
      const q = (cur.q ?? []).filter((t) => now - t < 3_600_000), dd = (cur.d ?? []).filter((t) => now - t < FAST.quotes.declinedBlockS * 1000), open = (cur.open ?? []).filter((o) => o.until > now);
      if (dd.length >= FAST.quotes.declinesPerHour) return { result: { ok: false, reason: "declined", retry: Math.ceil((dd[0] + FAST.quotes.declinedBlockS * 1000 - now) / 1000) } };
      if (q.filter((t) => now - t < 60_000).length >= FAST.quotes.perMinute) return { result: { ok: false, reason: "rate", retry: 60 } };
      if (q.length >= FAST.quotes.perHour) return { result: { ok: false, reason: "rate", retry: Math.ceil((q[0] + 3_600_000 - now) / 1000) } };
      if (open.length >= FAST.quotes.open) return { result: { ok: false, reason: "open_quotes", retry: Math.ceil((open[0].until - now) / 1000) } };
      return { next: { q: [...q, now], d: dd, open }, result: { ok: true } };
    });
  } catch { return no("store"); }
  if (!rl.ok) return no(rl.reason, { retryAfterS: rl.retry });
  // kill switch, the solver's heartbeat, the watchdog's row: each must be READ and say yes
  const [kill, beat, watch] = await Promise.all([d.store.get<KillRow>(K.kill), d.store.get<FastBeat>(K.beat), d.store.get<FastWatchRow>(K.watch)].map((p) => p.catch(() => ({ v: null, read: false })))) as [{ v: KillRow | null; read: boolean }, { v: FastBeat | null; read: boolean }, { v: FastWatchRow | null; read: boolean }];
  if (!kill.read || kill.v) return no("killed");
  const b = beat.v;
  if (!beat.read || !b || now - b.at > FAST.beatStaleMs || !b.leader || b.killed) return no("solver_away");
  const w = watch.v;
  if (!watch.read || !w || now - w.at > FAST.watchStaleMs || w.fastOff) return no("watchdog");
  if (w.tickersOff.includes(stock.ticker)) return no("token_off");
  if (side === "buy" ? w.buysOff || b.buysOff : w.sellsOff || b.sellsOff) return no(b.buysOff || b.sellsOff ? "gas" : "validators");
  // the server's clock against Starknet's latest block
  const head = await d.snHeadTime().catch(() => null);
  const nowS = Math.floor(now / 1000);
  if (head === null || nowS - head < -FAST.clock.behindS || nowS - head > FAST.clock.aheadS) return no("clock");
  const session = sessionProblem(side, now);
  if (session) return no(session);
  const e = await d.escrow(stock, user).catch(() => null);
  if (!e) return no("fee");
  if (e.paused) return no("escrow_paused");
  if (!e.listed || !e.enabled) return no("token_off");
  if (BigInt(e.usdc) !== BigInt(env.usdc)) return no("off");
  if (!Number.isInteger(e.feeBps) || e.feeBps < 0 || e.feeBps > 100) return no("fee");
  const cap6 = e.maxOrder6 < FAST.orderCap6 ? e.maxOrder6 : FAST.orderCap6;
  const lanes = async (ls: LaneId[]) => (await Promise.all(ls.map((l) => d.lane(l).catch(() => false)))).every(Boolean);
  const caps = await d.store.get<CapRow[]>(K.caps).catch(() => ({ v: null, read: false }));
  if (!caps.read) return no("store");

  let q: Omit<FastQuote, "quoteId">, usd6: bigint;
  const deadline = nowS + FAST.ttlS[side];
  const order = (amountIn: bigint, minOut: bigint) => ({ user, solver: env.fast.solverSn, token: stock.sToken, amountIn: String(amountIn), minOut: String(minOut), maxFeeBps: e.feeBps, deadline });
  if (side === "buy") {
    usd6 = amount;
    if (amount < FAST.minOrder6 || amount > cap6) return no("size");
    if (b.buysInFlight >= FAST.buysInFlight || (b.buysByTicker[stock.ticker] ?? 0) >= FAST.buysPerTicker) return no("caps", { retryAfterS: 20 });
    if (!capsAllow(caps.v ?? [], "buy", usd6, now, lim)) return no("caps");
    if (!(await lanes(["rhsn"]))) return no("validators");
    const bal = await d.balance(env.usdc, user).catch(() => null);
    if (bal === null || bal < amount) return no("balance", { standard: false });
    const s = buySpend(amount, e.feeBps);
    if (s.spend6 <= 0n) return no("size");
    if (b.rhUsdg6 === null || BigInt(b.rhUsdg6) < s.spend6 + FAST.floatBuffer6) return no("float");
    const [route, ref] = await Promise.all([d.kyber(USDG, stock.stock, s.spend6).catch(() => null), d.reference(stock).catch(() => null)]);
    if (!route || route.out <= 0n || d.now() - route.at > FAST.routeMaxAgeMs) return no("no_route");
    const band = bandProblem({ side, usdg6: s.spend6, tokens: route.out, decimals: stock.decimals, ref, now: d.now() });
    if (band) return no(band);
    const minOut = buyMinOut(route.out, slippage);
    if (minOut <= 0n) return no("size");
    q = { side, ticker: stock.ticker, escrow: stock.escrow, usdc: env.usdc, order: order(amount, minOut), expected: String(route.out), fee6: String(s.fee6), solverCost6: String(s.cost6), slippageBps: slippage, refUsd: ref?.usd ?? null, issuedAt: now, expiresAt: now + FAST.quoteValidS * 1000 };
  } else {
    if ((b.sellsByTicker[stock.ticker] ?? 0) >= FAST.sellsUnreleasedPerTicker || b.sellsUnreleased >= FAST.sellsUnreleased) return no("release_room", { text: busyText(null), retryAfterS: 60 });
    if (!(await lanes(["snrh", "rhsn"]))) return no("validators");
    const bal = await d.balance(stock.sToken, user).catch(() => null);
    if (bal === null || bal < amount) return no("balance", { standard: false });
    const [route, ref] = await Promise.all([d.kyber(stock.stock, USDG, amount).catch(() => null), d.reference(stock).catch(() => null)]);
    if (!route || route.out <= 0n || d.now() - route.at > FAST.routeMaxAgeMs) return no("no_route");
    const a = sellAmounts(route.out, e.feeBps, slippage);
    usd6 = a.gross6;
    if (a.gross6 < FAST.minOrder6 || a.gross6 > cap6 || a.minOut6 < 1_000_000n) return no("size");
    if (!capsAllow(caps.v ?? [], "sell", usd6, now, lim)) return no("caps");
    if (b.snUsdc6 === null || BigInt(b.snUsdc6) < a.gross6 + FAST.floatBuffer6) return no("float");
    const band = bandProblem({ side, usdg6: route.out, tokens: amount, decimals: stock.decimals, ref, now: d.now() });
    if (band) return no(band);
    const room = await d.rhRoom(stock.router).catch(() => null);
    const margin = (amount * FAST.orderCap6) / route.out;
    if (!room || room.paused || !(room.availableSale >= amount || room.available + room.availableSale >= amount + margin)) return no("release_room", { text: busyText(null), retryAfterS: 300 });
    q = { side, ticker: stock.ticker, escrow: stock.escrow, usdc: env.usdc, order: order(amount, a.minOut6), expected: String(a.net6), fee6: String(a.fee6), solverCost6: String(a.cost6), slippageBps: slippage, gross6: String(a.gross6), refUsd: ref?.usd ?? null, issuedAt: now, expiresAt: now + FAST.quoteValidS * 1000 };
  }
  const key = d.hmacKey();
  if (!key) return no("off");
  const quoteId = quoteIdOf({ side, user, solver: env.fast.solverSn, token: stock.sToken, amountIn: BigInt(q.order.amountIn), minOut: BigInt(q.order.minOut), maxFeeBps: e.feeBps, deadline, salt: d.salt() });
  const full: FastQuote & { feeBps: number } = { ...q, quoteId, feeBps: e.feeBps };
  const rec: QuoteRecord = { ...full, hmac: quoteHmac(key, full), used: false };
  try {
    await d.store.set(K.quote(quoteId), rec, FAST.ttlS[side] + 3_600);
    await d.store.mutate<RlRow, void>(K.rl(user), emptyRl, (cur) => ({ next: { ...cur, open: [...(cur.open ?? []).filter((o) => o.until > now), { id: quoteId, until: q.expiresAt }] }, result: undefined }));
  } catch { return no("store"); }
  const eta = fastEta(side, usd6);
  const { feeBps: _f, ...quote } = full;
  return { lane: "fast", quote, feeBps: e.feeBps, eta: { text: etaText(eta), landedS: eta.landedS, tailS: eta.tailS, refundWithinS: refundWithinS(side) } };
}

/** The page tells the server the order it sent (a hint: the solver acts on chain events only, never on this). It
 *  closes the address's open-quote slot and lets the status endpoint answer "Order placed" at once. */
export async function fastSubmitted(d: Pick<QuoteDeps, "store" | "now">, body: { quoteId?: unknown; orderId?: unknown; tx?: unknown }): Promise<{ ok: boolean }> {
  const quoteId = felt(body.quoteId), id = felt(body.orderId), tx = felt(body.tx);
  if (!quoteId || !id || !tx) throw bad("That isn't a fast-lane order.");
  const rec = (await d.store.get<QuoteRecord>(K.quote(quoteId))).v;
  if (!rec) return { ok: false };
  await d.store.set(K.hint(id), { quoteId, tx, at: d.now(), side: rec.side, ticker: rec.ticker, deadline: rec.order.deadline, amountIn: rec.order.amountIn, minOut: rec.order.minOut }, 3_600);
  await d.store.mutate<RlRow, void>(K.rl(rec.order.user), emptyRl, (cur) => ({ next: { ...cur, open: (cur.open ?? []).filter((o) => o.id !== quoteId) }, result: undefined })).catch(() => {});
  return { ok: true };
}

/** One order for the page. From the solver's journal row when there is one; before that, from the page's own hint
 *  (step "opened", never a trade row). null = unknown order. */
export async function fastOrder(d: Pick<QuoteDeps, "store" | "now">, rawId: unknown): Promise<FastOrderView | null> {
  const id = felt(rawId);
  if (!id) throw bad("That isn't a fast-lane order.");
  const job = (await d.store.get<FastJob>(K.job(id))).v;
  if (job) return jobView(job);
  const h = (await d.store.get<{ quoteId: string; tx: string; at: number; side: FastSide; ticker: string; deadline: number; amountIn: string; minOut: string }>(K.hint(id))).v;
  if (!h) return null;
  return { id, side: h.side, ticker: h.ticker, step: "opened", final: false, showRow: false, refund: "none", deadline: h.deadline, openTx: h.tx, fillTx: null, refundTx: null, amountIn: h.amountIn, minOut: h.minOut, received: null, note: null, at: h.at };
}

/** What the page shows before a quote: is the lane open at all, and the numbers its copy is built from. */
export async function fastHealth(d: Pick<QuoteDeps, "store" | "now" | "env">): Promise<{ open: boolean; reason: string | null; text: string | null }> {
  if (!d.env()) return { open: false, reason: "off", text: reasonText("off") };
  const now = d.now();
  const [kill, beat, watch] = await Promise.all([d.store.get<KillRow>(K.kill), d.store.get<FastBeat>(K.beat), d.store.get<FastWatchRow>(K.watch)]);
  const reason = !kill.read || kill.v ? "killed" : !beat.read || !beat.v || now - beat.v.at > FAST.beatStaleMs || !beat.v.leader || beat.v.killed ? "solver_away" : !watch.read || !watch.v || now - watch.v.at > FAST.watchStaleMs || watch.v.fastOff ? "watchdog" : null;
  return { open: !reason, reason, text: reason ? reasonText(reason) : null };
}
