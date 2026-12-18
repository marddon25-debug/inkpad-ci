import "server-only";
// STARKPad stocks fast lane, INSTANT MODE: the quote, the pre-send check and the result behind /api/starknet/stock-fast
// (actions "instant", "instant_check", GET ?swap=), on injected InstantDeps (live: stockFastLive.ts; tests and the
// simulator: in-memory chains). The rule of this file, as for the order path: NEVER a signed quote unless every gate
// says yes, and anything unread is a refusal:
//   flags and the pinned quote key; the signing role of this process; region and stage; per-IP, per-account and global
//   quote caps; the kill switch; the watchdog's row; the clock against Starknet; the US session; the escrow's pause,
//   token and fee; instant_config (the on-chain key must be the pinned key); swap_room less what live quotes already
//   hold; the route's price; the reference price (a stale feed = no quotes); the quoted price against the reference.
// A refusal names its reason and says whether the fast ORDER path may take the trade instead (`lane: "order"`).
// The quote key itself is never seen here: deps.signer() returns a signing function (or null) and the key's PUBLIC part.
import type { Address } from "viem";
import { USDG, type RouteBConfig } from "../../starknet/stockRouteB";
import { FAST, fastStock, reasonText, sessionProblem, type FastConfig, type FastSide, type FastStock, type RefPrice } from "../../starknet/stockFast";
import {
  ECDSA_HASH_BOUND, INSTANT_LIMITS, SIDE_BUY, SIDE_SELL, bandAllows, bandValue, instantError, quoteHash, swapCalls, swapOf, type PriceBand,
  type InstantConfig, type InstantFix, type InstantQuote, type SnCall, type SnEventLike, type SwapEvent, type SwapRoom,
} from "../../starknet/stockFastAbi";
import { INSTANT, INSTANT_REASON, instantMinOut, instantOf, instantPriceProblem, priceBuy, priceSell, quotePrice6, type InstantWire } from "../../starknet/stockFastInstant";
import { K, noteEpoch, type FastStore, type FastWatchRow, type KillRow } from "./stockFastStore";
import type { EscrowView } from "./stockFastQuote";

export interface InstantSigner { key: string; sign(hash: string): [string, string] }
export interface InstantDeps {
  now(): number;
  store: FastStore;
  env(): { fast: FastConfig; b: RouteBConfig; usdc: string } | null;
  /** Region and stage for this caller (route B's guard): null = allowed, else the plain reason. */
  access(user: string): Promise<string | null>;
  ipKey(): string;
  snHeadTime(): Promise<number | null>;
  escrow(stock: FastStock, user: string): Promise<EscrowView | null>;
  /** instant_config() and swap_room(token) read together; null = unread. */
  instant(stock: FastStock): Promise<{ config: InstantConfig; room: SwapRoom } | null>;
  kyber(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<{ out: bigint; at: number } | null>;
  reference(stock: FastStock): Promise<RefPrice | null>;
  /** null = this process may not sign quotes (no quoter role, or no key). */
  signer(): InstantSigner | null;
  /** 248 random bits, non-zero, as 0x-hex. */
  quoteId(): string;
  /** Simulate `calls` from `user` on current state (signature and fee skipped). null = the node didn't answer. */
  simulate(user: string, calls: SnCall[]): Promise<{ ok: boolean; reason?: string } | null>;
  receipt(tx: string): Promise<{ status: "success" | "reverted" | null; accepted: boolean; events: SnEventLike[]; reason?: string } | null>;
  /** price_band(token) (null = unread or no band). A quote is signed only strictly inside a band that stays fresh for
   *  the quote's whole life; a missing, stale or unread band = no quote. */
  band(stock: FastStock): Promise<PriceBand | null>;
}

export type InstantAnswer =
  | { lane: "instant"; wire: InstantWire }
  | { lane: "order" | "none"; reason: string; text: string; retryAfterS: number | null };

/** What a live quote holds of the escrow's room until it expires (released early only when its swap reverted). */
export interface Reservation { id: string; user: string; token: string; side: FastSide; usdc6: string; tokens: string; until: number; /** the value the caps count (band max price) */ value6?: string }
export interface InstantRecord { wire: InstantWire; ticker: string; used: boolean; tx?: string; outcome?: "done" | "reverted" }

const felt = (s: unknown): string | null => { try { if (typeof s !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(s)) return null; const v = BigInt(s); return v > 0n && v < 2n ** 251n ? "0x" + v.toString(16) : null; } catch { return null; } };
const uint = (s: unknown): bigint | null => (typeof s === "string" && /^[0-9]{1,40}$/.test(s) ? BigInt(s) : null);
const bad = (m: string) => Object.assign(new Error(m), { status: 400, expose: true });
const B = (s: string) => BigInt(s);

// per-IP counters: memory only (the caller already salted the IP for the day)
const ipHits = new Map<string, number[]>();
export const resetInstantLimits = () => ipHits.clear();
function ipAllow(key: string, now: number): boolean {
  const live = (ipHits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (live.length >= INSTANT.perIpMinute) { ipHits.set(key, live); return false; }
  live.push(now); ipHits.set(key, live);
  if (ipHits.size > 20_000) ipHits.delete(ipHits.keys().next().value!);
  return true;
}
interface AcctRow { q: number[] }
interface GlobalRow { q: number[] }

/** Sum of what live reservations hold, for one token and overall. */
export function held(rows: readonly Reservation[], token: string, now: number) {
  const live = rows.filter((r) => r.until > now);
  const sum = (xs: readonly Reservation[], f: (r: Reservation) => bigint) => xs.reduce((a, r) => a + f(r), 0n);
  const mine = live.filter((r) => BigInt(r.token) === BigInt(token));
  return {
    live,
    /** shares that buys may take out of the token inventory */ tokensOut: sum(mine.filter((r) => r.side === "buy"), (r) => B(r.tokens)),
    /** USDC that sells may take out of the USDC inventory */ usdcOut: sum(live.filter((r) => r.side === "sell"), (r) => B(r.usdc6)),
    /** every live quote's USDC leg counts against the hourly USDC bucket, its share leg against the token's bucket */
    usdcLegs: sum(live, (r) => B(r.value6 ?? r.usdc6)), tokenLegs: sum(mine, (r) => B(r.tokens)),
    liveUsd6: sum(live, (r) => B(r.value6 ?? r.usdc6)),
  };
}
/** Can a quote with these legs be taken from the room, after what live quotes hold? `value6` is what the escrow's caps
 *  count (the share leg at the band's max price, rounded up). null = yes, else the reason. */
export function roomProblem(room: SwapRoom, h: ReturnType<typeof held>, side: FastSide, usdc6: bigint, tokens: bigint, value6: bigint = usdc6): "size" | "token_off" | "inventory" | "hourly" | null {
  if (room.swapMaxTokens <= 0n) return "token_off";
  if (tokens > room.swapMaxTokens || usdc6 < INSTANT_LIMITS.minUsdc6 || value6 > room.swapMaxUsdc6) return "size";
  if (side === "buy" ? tokens > room.tokenInventory - h.tokensOut : usdc6 > room.usdcInventory - h.usdcOut) return "inventory";
  if (value6 > room.usdcHourlyRoom - h.usdcLegs || tokens > room.tokenHourlyRoom - h.tokenLegs) return "hourly";
  return null;
}

export async function instantQuote(d: InstantDeps, body: { side?: unknown; ticker?: unknown; user?: unknown; amount?: unknown }, opt: { canary?: boolean } = {}): Promise<InstantAnswer> {
  const side = body.side === "buy" || body.side === "sell" ? (body.side as FastSide) : null;
  const user = felt(body.user), amount = uint(body.amount);
  if (!side || !user || amount === null || amount <= 0n || typeof body.ticker !== "string") throw bad("That instant price request isn't valid.");
  const now = d.now(), nowS = Math.floor(now / 1000);
  const no = (reason: string, retryAfterS: number | null = null, text?: string): InstantAnswer => {
    const r = INSTANT_REASON[reason];
    return { lane: r?.order ? "order" : "none", reason, text: text ?? r?.text ?? reasonText(reason), retryAfterS };
  };
  const env = d.env();
  if (!env || !env.fast.quoteKey) return no("instant_off");
  const stock = fastStock(env.fast, env.b, body.ticker);
  if (!stock) return no("token_off");
  const signer = d.signer();
  if (!signer) return no("instant_off");
  if (BigInt(signer.key) !== BigInt(env.fast.quoteKey)) return no("key");
  if (!opt.canary) {
    const closed = await d.access(user).catch(() => "STARKPad couldn't check access right now.");
    if (closed) return { lane: "none", reason: "access", text: closed, retryAfterS: null };
    if (!ipAllow(d.ipKey(), now)) return no("rate", 60);
    let ok: string | null;
    try {
      ok = await d.store.mutate<AcctRow, string | null>(K.irl(user), () => ({ q: [] }), (cur) => {
        const q = (cur.q ?? []).filter((t) => now - t < 3_600_000);
        if (q.filter((t) => now - t < 60_000).length >= INSTANT.perAccount.perMinute || q.length >= INSTANT.perAccount.perHour) return { result: "rate" };
        return { next: { q: [...q, now] }, result: null };
      });
      if (!ok) ok = await d.store.mutate<GlobalRow, string | null>(K.iglobal, () => ({ q: [] }), (cur) => {
        const q = (cur.q ?? []).filter((t) => now - t < 60_000);
        if (q.length >= INSTANT.global.perMinute) return { result: "busy" };
        return { next: { q: [...q, now] }, result: null };
      });
    } catch { return no("instant_off"); }
    if (ok) return no(ok, ok === "rate" ? 60 : 5);
  }
  // kill switch and the watchdog's row: each must be READ and say yes
  const [kill, watch] = await Promise.all([d.store.get<KillRow>(K.kill).catch(() => ({ v: null, read: false })), d.store.get<FastWatchRow>(K.watch).catch(() => ({ v: null, read: false }))]);
  if (!kill.read || kill.v) return { lane: "none", reason: "killed", text: reasonText("killed"), retryAfterS: null };
  if (!opt.canary) {
    const w = watch.v;
    if (!watch.read || !w || now - w.at > FAST.watchStaleMs || w.fastOff) return { lane: "none", reason: "watchdog", text: reasonText("watchdog"), retryAfterS: null };
    if (w.tickersOff.includes(stock.ticker)) return no("token_off");
  }
  const head = await d.snHeadTime().catch(() => null);
  if (head === null || nowS - head < -FAST.clock.behindS || nowS - head > FAST.clock.aheadS) return { lane: "none", reason: "clock", text: reasonText("clock"), retryAfterS: 5 };
  const session = sessionProblem(side, now);
  if (session) return { lane: "none", reason: session, text: reasonText(session), retryAfterS: null };
  const [e, inst] = await Promise.all([d.escrow(stock, user).catch(() => null), d.instant(stock).catch(() => null)]);
  if (!e || !inst) return no("instant_off");
  if (e.paused) return no("paused");
  if (!e.listed || !e.enabled) return no("token_off");
  if (BigInt(e.usdc) !== BigInt(env.usdc)) return no("instant_off");
  if (!Number.isInteger(e.feeBps) || e.feeBps < 0 || e.feeBps > 100) return no("instant_off");
  if (BigInt(inst.config.quoteKey) !== BigInt(env.fast.quoteKey)) return no("key");
  if (inst.config.maxQuoteTtlS < INSTANT.quoteTtlS || inst.config.maxQuoteTtlS > INSTANT_LIMITS.maxQuoteTtlS) return no("instant_off");
  const resRow = await d.store.get<Reservation[]>(K.ires).catch(() => ({ v: null, read: false }));
  if (!resRow.read) return no("instant_off");
  const h = held(resRow.v ?? [], stock.sToken, now);

  // price: the route's output for this trade, less the spread; then the quoted price against the reference
  let amountOut: bigint, usdcLeg: bigint, tokenLeg: bigint, fee6: bigint, net6: bigint | null, usdForPrice: bigint;
  if (side === "buy") {
    if (amount < INSTANT.minUsd6) return no("min");
    const fee = priceBuy(amount, e.feeBps, 0n);
    const route = await d.kyber(USDG, stock.stock, fee.spend6).catch(() => null);
    if (!route || route.out <= 0n || d.now() - route.at > FAST.routeMaxAgeMs) return no("no_route");
    const p = priceBuy(amount, e.feeBps, route.out);
    amountOut = p.out; usdcLeg = amount; tokenLeg = p.out; fee6 = p.fee6; net6 = null; usdForPrice = p.spend6;
  } else {
    const route = await d.kyber(stock.stock, USDG, amount).catch(() => null);
    if (!route || route.out <= 0n || d.now() - route.at > FAST.routeMaxAgeMs) return no("no_route");
    const p = priceSell(route.out, e.feeBps);
    if (p.gross6 < INSTANT.minUsd6) return no("min");
    amountOut = p.gross6; usdcLeg = p.gross6; tokenLeg = amount; fee6 = p.fee6; net6 = p.net6; usdForPrice = p.gross6;
  }
  if (amountOut <= 0n) return no("size");
  const ref = await d.reference(stock).catch(() => null);
  const pp = instantPriceProblem({ side, usd6: usdForPrice, tokens: tokenLeg, decimals: stock.decimals, ref, now: d.now() });
  if (pp) return no(pp);
  // the on-chain band (build notes 9.5): the swap's own legs strictly inside it, fresh until after the quote expires
  const band = await d.band(stock).catch(() => null);
  const validFrom = head - INSTANT.validFromBackS, expiry = validFrom + INSTANT.quoteTtlS;
  if (!band || !bandAllows(band, usdcLeg, tokenLeg, expiry + 2, true) || !bandAllows(band, usdcLeg, tokenLeg, validFrom, true)) return no("band", 5);
  const value6 = bandValue(band, tokenLeg);
  const rp = roomProblem(inst.room, h, side, usdcLeg, tokenLeg, value6);
  if (rp) return no(rp);
  // the epoch fence: sign only with the epoch read together with the matching key, and never below the highest epoch
  // seen (set_quote_key and void_quotes both bump it; a lagging node would hand out quotes that revert 'quote voided')
  const epoch = inst.config.quoteEpoch;
  const fence = await noteEpoch(d.store, stock.escrow, epoch);
  if (fence === null) return no("instant_off");
  if (fence > epoch) return no("instant_off", 2);

  // the quote, its hash (exactly the contract's compute_quote_hash) and the signature
  let q: InstantQuote | null = null, hsh = "";
  for (let i = 0; i < 4 && !q; i++) {
    const c: InstantQuote = { side: side === "buy" ? SIDE_BUY : SIDE_SELL, user, token: stock.sToken, amountIn: amount, amountOut, maxFeeBps: e.feeBps, validFrom: BigInt(validFrom), expiry: BigInt(expiry), epoch, quoteId: d.quoteId() };
    const x = quoteHash(stock.escrow, c);
    if (BigInt(c.quoteId) !== 0n && BigInt(x) < ECDSA_HASH_BOUND) { q = c; hsh = x; }
  }
  if (!q) return no("instant_off");
  let sig: [string, string];
  try { sig = signer.sign(hsh); } catch { return no("instant_off"); }
  const wire: InstantWire = {
    quoteId: q.quoteId, side, ticker: stock.ticker, escrow: stock.escrow, usdc: env.usdc,
    quote: { user, token: stock.sToken, amountIn: String(amount), amountOut: String(amountOut), maxFeeBps: e.feeBps, validFrom, expiry, epoch: String(epoch) },
    sig, feeBps: e.feeBps, fee6: String(fee6), net6: net6 === null ? null : String(net6),
    priceUsd6: String(quotePrice6(side, usdForPrice, tokenLeg, stock.decimals)), refUsd: ref?.usd ?? null, issuedAt: now, expiresAt: expiry * 1000,
  };
  if (opt.canary) return { lane: "instant", wire };
  // reserve the room atomically (the check is repeated inside the write: two quotes can't both take the last shares)
  const r: Reservation = { id: q.quoteId, user, token: stock.sToken, side, usdc6: String(usdcLeg), tokens: String(tokenLeg), value6: String(value6), until: (expiry + 2) * 1000 };
  let taken: string | null;
  try {
    taken = await d.store.mutate<Reservation[], string | null>(K.ires, () => [], (cur) => {
      const hh = held(cur, stock.sToken, now);
      if (hh.live.filter((x) => BigInt(x.user) === BigInt(user)).length >= INSTANT.perAccount.live) return { result: "live_quotes" };
      if (hh.live.length >= INSTANT.global.live || hh.liveUsd6 + value6 > INSTANT.global.liveUsd6) return { result: "busy" };
      const p2 = roomProblem(inst.room, hh, side, usdcLeg, tokenLeg, value6);
      if (p2) return { result: p2 };
      return { next: [...hh.live, r], result: null };
    });
  } catch { return no("instant_off"); }
  if (taken) return no(taken, taken === "live_quotes" ? INSTANT.quoteTtlS : 5);
  // a QuotesVoided seen while this quote was being priced (key change or void): drop it rather than hand out a dead one
  const fence2 = await noteEpoch(d.store, stock.escrow, epoch);
  if (fence2 === null || fence2 > epoch) { await releaseReservation(d.store, q.quoteId).catch(() => {}); return no("instant_off", 2); }
  try { await d.store.set<InstantRecord>(K.iquote(q.quoteId), { wire, ticker: stock.ticker, used: false }, 3_600); }
  catch { await releaseReservation(d.store, q.quoteId).catch(() => {}); return no("instant_off"); }
  return { lane: "instant", wire };
}

export const releaseReservation = (s: FastStore, id: string) =>
  s.mutate<Reservation[], void>(K.ires, () => [], (cur) => ({ next: cur.filter((r) => BigInt(r.id) !== BigInt(id)), result: undefined }));

/** The calls the user's wallet will sign for a stored quote, built by the server from ITS record (never from the page). */
export function instantCallsOf(rec: InstantRecord): SnCall[] {
  const q = instantOf(rec.wire);
  return swapCalls({ escrow: rec.wire.escrow, usdc: rec.wire.usdc, quote: q, minOut: instantMinOut(q), sig: rec.wire.sig });
}

/** Before the wallet opens: is the stored quote still alive, does the page's min_out equal the displayed output, and
 *  does the exact multicall simulate from the user's account? A failure names the fix (one-tap re-quote, fall back to
 *  the order path, or the user's own wallet) and nothing is sent. */
export async function instantCheck(d: Pick<InstantDeps, "now" | "store" | "simulate">, body: { quoteId?: unknown; user?: unknown; minOut?: unknown }): Promise<{ ok: true } | { ok: false; fix: InstantFix; text: string; code: string | null }> {
  const id = felt(body.quoteId), user = felt(body.user), minOut = uint(body.minOut);
  if (!id || !user || minOut === null) throw bad("That instant check isn't valid.");
  const rec = (await d.store.get<InstantRecord>(K.iquote(id)).catch(() => ({ v: null }))).v;
  if (!rec) return { ok: false, fix: "requote", text: "That price has expired. Get a new price: one tap.", code: "quote expired" };
  if (BigInt(rec.wire.quote.user) !== BigInt(user)) return { ok: false, fix: "requote", text: "That price is for a different wallet. Get a new price.", code: "caller is not the user" };
  if (rec.used) return { ok: false, fix: "requote", text: "That price was already used. Get a new price.", code: "quote already used" };
  const q = instantOf(rec.wire);
  if (minOut !== instantMinOut(q)) return { ok: false, fix: "requote", text: "Your minimum doesn't match the price shown. Get a new price.", code: "below the minimum" };
  if (rec.wire.quote.expiry - Math.floor(d.now() / 1000) < INSTANT.minLeftS) return { ok: false, fix: "requote", text: "The price expired before your wallet opened. Get a new price: one tap.", code: "quote expired" };
  const sim = await d.simulate(user, instantCallsOf(rec)).catch(() => null);
  if (!sim) return { ok: false, fix: "unknown", text: "STARKPad couldn't check this trade against Starknet right now. Nothing was sent.", code: null };
  if (sim.ok) return { ok: true };
  const m = instantError(sim.reason);
  if (m.fix === "fallback" || m.fix === "paused") await releaseReservation(d.store, id).catch(() => {});
  return { ok: false, ...m };
}

/** The trade as the page may show it: ONLY from a success receipt that carries this quote's SwapBuy / SwapSell from the
 *  escrow (owner rule: "sent" is a status, never a row). A revert names its fix; no receipt yet = pending. */
export async function instantResult(d: Pick<InstantDeps, "store" | "receipt">, rawId: unknown, rawTx: unknown): Promise<{ status: "pending" } | { status: "done"; final: boolean; swap: Record<string, string | number> } | { status: "reverted"; fix: InstantFix; text: string }> {
  const id = felt(rawId), tx = felt(rawTx);
  if (!id || !tx) throw bad("That isn't an instant trade.");
  const rec = (await d.store.get<InstantRecord>(K.iquote(id)).catch(() => ({ v: null }))).v;
  if (!rec) return { status: "pending" };
  const r = await d.receipt(tx).catch(() => null);
  if (!r || r.status === null) return { status: "pending" };
  if (r.status === "reverted") {
    if (!rec.outcome) { await releaseReservation(d.store, id).catch(() => {}); await d.store.set<InstantRecord>(K.iquote(id), { ...rec, tx, outcome: "reverted" }, 3_600).catch(() => {}); }
    const m = instantError(r.reason);
    return { status: "reverted", fix: m.fix, text: m.text };
  }
  const s: SwapEvent | null = swapOf(r.events, rec.wire.escrow, id);
  if (!s) return { status: "pending" }; // a success receipt without this quote's event is not this trade
  if (!rec.used) await d.store.set<InstantRecord>(K.iquote(id), { ...rec, used: true, tx, outcome: "done" }, 3_600).catch(() => {});
  return {
    status: "done", final: r.accepted,
    swap: s.side === "buy"
      ? { side: "buy", ticker: rec.ticker, paid: String(s.usdcIn), received: String(s.tokensOut), fee: String(s.fee), feeBps: s.feeBps, tx }
      : { side: "sell", ticker: rec.ticker, paid: String(s.tokensIn), received: String(s.usdcToUser), fee: String(s.fee), feeBps: s.feeBps, tx },
  };
}

/** Whether the page may offer instant mode at all right now (the quote itself re-checks everything). */
export async function instantHealth(d: Pick<InstantDeps, "store" | "now" | "env" | "signer">): Promise<{ open: boolean; reason: string | null }> {
  const env = d.env();
  if (!env || !env.fast.quoteKey) return { open: false, reason: "instant_off" };
  const s = d.signer();
  if (!s) return { open: false, reason: "instant_off" };
  if (BigInt(s.key) !== BigInt(env.fast.quoteKey)) return { open: false, reason: "key" };
  const [kill, watch] = await Promise.all([d.store.get<KillRow>(K.kill), d.store.get<FastWatchRow>(K.watch)]).catch(() => [{ v: null, read: false }, { v: null, read: false }] as const);
  if (!kill.read || kill.v) return { open: false, reason: "killed" };
  if (!watch.read || !watch.v || d.now() - watch.v.at > FAST.watchStaleMs || watch.v.fastOff) return { open: false, reason: "watchdog" };
  return { open: true, reason: null };
}
