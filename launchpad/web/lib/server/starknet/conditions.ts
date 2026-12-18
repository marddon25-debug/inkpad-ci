import "server-only";
import { LruMap } from "@/lib/lruMap";
// STARKNET ADVANCED ORDERS, server side (see lib/starknet/conditions.ts): a KV store of each wallet's orders,
// the Starknet price the watcher compares against, and one watcher pass. It NEVER signs or executes: a crossing
// only moves the order to "triggered" (and sends a push); the page then opens a fresh quote the user signs.
// The trigger rules are UniPad's own (lib/live/conditionTypes + conditionWatch, imported, not changed).
// The watcher is Arc's design (lib/live/shardWatch.ts): a sharded index `sn:cond2:ix:<n>` with per-wallet revs
// (no wallet cap, a conditional prune), a mirror synced in the background, one price read per token per tick,
// a KV write only on fire / expiry / new trailing peak, prices and order changes on the live bus.
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { busOrder, busPrice, busTokens } from "@/lib/server/live/bus";
import { ShardWatch } from "@/lib/live/shardWatch";
import { sendPush } from "@/lib/server/push/push";
import { verifyStarknetTyped } from "@/lib/server/communityVerify";
import { newCondition, type ConditionOrder } from "@/lib/live/conditionTypes";
import { PRICE_MAX_AGE_MS } from "@/lib/live/conditionWatch";
import { orderKindLabel } from "@/lib/live/orders";
import { snCondAuthTypedData, snKey, snWatchEntry, SN_COND_AUTH_MAX_TTL_MS, SN_ORDERS_CHAIN, SN_ORDERS_DOMAIN_LEGACY, SN_WATCH_KEYS, validateSnCondition } from "@/lib/starknet/conditions";
import { CORE_TOKENS, STRK } from "@/lib/starknet/constants";
import { snMcapFallback, ocoNeedsBalance, opCancel, opCancelAll, opClaim, opConsume, opFail, opRearm, opRelease, opReplace, opSent, snJoinGroup, trimBook, validateSnGroup, validateSnSize, type SnInput, type SnOrder } from "@/lib/starknet/orderOps";
import { SN_PRESIGNED_ENABLED } from "@/lib/starknet/presigned";
import { readCurve } from "./curve";
import { stageBuyRefusal } from "./launchStage";
import { lastMarket, tokenMarket } from "./market";
import { quoteUsd } from "./prices";

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";
const MAX_OPEN = 20;
const HISTORY_KEEP = 30;
const walletKey = (maker: string) => SN_WATCH_KEYS.walletKey(maker);
const entryOf = snWatchEntry;
const isActive = (o: ConditionOrder) => o.status === "armed" || o.status === "triggered";
const kick = () => (globalThis as { __unipadSnConditionKick?: () => void }).__unipadSnConditionKick?.();

function refuse(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, expose: true });
}

// ── wallet ownership: one SNIP-12 signature per session, checked by the account's own is_valid_signature ──
const verified = new Map<string, number>(); // `${maker}|${exp}|${sig}` -> exp
/** x-sn-cond-auth: base64 JSON {maker, exp, signature: string[]}. Fails closed; a checked capability is
 *  remembered until it expires (one RPC per session, not per request). */
export async function snConditionAuthorized(req: Request, makerIn: string): Promise<boolean> {
  const maker = snKey(makerIn);
  const header = req.headers.get("x-sn-cond-auth");
  if (!maker || !header) return false;
  let p: { maker?: unknown; exp?: unknown; signature?: unknown };
  try { p = JSON.parse(Buffer.from(header, "base64").toString("utf8")); } catch { return false; }
  const exp = Number(p.exp), now = Date.now();
  if (snKey(p.maker) !== maker || !Number.isFinite(exp) || exp <= now || exp - now > SN_COND_AUTH_MAX_TTL_MS) return false;
  if (!Array.isArray(p.signature)) return false;
  const k = `${maker}|${exp}|${p.signature.join(",")}`;
  if ((verified.get(k) ?? 0) > now) return true;
  let ok = await verifyStarknetTyped(maker, snCondAuthTypedData(maker, exp), p.signature);
  // signed before the prompt was renamed (an open tab, a saved session): still this wallet's own signature
  if (ok === false) ok = await verifyStarknetTyped(maker, snCondAuthTypedData(maker, exp, SN_ORDERS_DOMAIN_LEGACY), p.signature);
  if (ok === "unreachable") refuse("Couldn't reach Starknet to check your signature. Try again.", 503);
  if (!ok) return false;
  verified.set(k, exp);
  if (verified.size > 5_000) for (const [kk, e] of verified) if (e <= now) verified.delete(kk);
  return true;
}

// ── the price the watcher compares against ─────────────────────────────────────────────────────────────
// A bonding-curve token: the pad's spot (virtual STRK / virtual tokens) x STRK's USD price, 1B supply.
// Anything else (graduated, v2 / Ekubo launches, other tokens): the on-chain market reader's price.
const priceMemo = new Map<string, { at: number; p: Promise<{ priceUsd: number; mcapUsd: number } | null> }>();
const notCurve = new LruMap<string, number>(5000); // bounded, LRU (2026-12-07 perf audit)
/** Any read longer than this answers null for this tick (the read carries on and is cached for the next). */
const PRICE_BUDGET_MS = 1_500;
const within = <T,>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);
async function readPrice(token: string): Promise<{ priceUsd: number; mcapUsd: number } | null> {
  // STRK, ETH, USDC…: their USD price (a market scan of a major would never finish); no market cap
  const core = CORE_TOKENS.find((c) => snKey(c.address) === token);
  if (core) {
    const usd = await quoteUsd(core.address, core.decimals).catch(() => 0);
    return usd > 0 ? { priceUsd: usd, mcapUsd: 0 } : null;
  }
  if ((notCurve.get(token) ?? 0) < Date.now()) {
    // an RPC error is NOT "not a curve token": no price this tick, asked again next tick
    const c = await readCurve(token);
    if (c && !c.curve.migrated) {
      const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
      const spot = (Number(BigInt(c.curve.virtualQuoteReserves)) / 1e18) / (Number(BigInt(c.curve.virtualTokenReserves)) / 1e6);
      return strkUsd > 0 && spot > 0 ? { priceUsd: spot * strkUsd, mcapUsd: spot * strkUsd * 1e9 } : null;
    }
    // not a curve launch, or graduated (it never goes back): the market reader from now on
    notCurve.set(token, Date.now() + (c ? 24 * 3600_000 : 10 * 60_000));
  }
  const m = await tokenMarket(token);
  return m && m.priceUsd > 0 ? { priceUsd: m.priceUsd, mcapUsd: m.mcapUsd } : null;
}
export function snOrderPrice(tokenIn: string, maxAgeMs = PRICE_MAX_AGE_MS): Promise<{ priceUsd: number; mcapUsd: number } | null> {
  const token = snKey(tokenIn);
  if (!token) return Promise.resolve(null);
  const hit = priceMemo.get(token);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.p;
  const inner = readPrice(token);
  // a read that lands after the budget still becomes the token's last good price (snPublicQuote's fallback)
  inner.then((v) => { if (v && v.priceUsd > 0) lastGood.set(token, { ...v, at: Date.now() }); }, () => {});
  const p = within(inner, PRICE_BUDGET_MS).then((v) => { if (v && v.priceUsd > 0) priceSeenAt.set(token, Date.now()); else priceMissed.n++; return v; });
  priceMemo.set(token, { at: Date.now(), p });
  if (priceMemo.size > 2_000) priceMemo.delete(priceMemo.keys().next().value!);
  return p;
}

/** When each token's price was last READ (not skipped): a tick whose read ran over the budget or failed compares
 *  nothing, so the list tells the page how old the watcher's price is and the page says so (never a silent skip). */
const priceSeenAt = new LruMap<string, number>(5000);
const priceMissed = { n: 0 };
/** Tokens with armed orders (refreshed by every tick): the public quotes endpoint prices these freely. */
let armedTokens = new Set<string>();
/** Every token's last price that was actually read (any path through snOrderPrice), for the public quote's fallback. */
const lastGood = new LruMap<string, { priceUsd: number; mcapUsd: number; at: number }>(5000);
/** How old a last good price the public quote may still show (marked with `ageS`): display and the order form only.
 *  A trigger compares only fresh reads (tickSnConditions -> snOrderPrice), and a swap's minimum-out is always from a fresh
 *  quote at send time. */
export const PUBLIC_STALE_MS = 10 * 60_000;
/** Cold market reads the public quote may START per minute, server-wide, for a token no page has loaded (the shared RPC
 *  budget: a scan is several calls). 2026-12-14: such a token answered null for good (TP/SL on 0x00e3…de2a: its first
 *  read ran over 1.5 s, it was marked "not a curve token", and from then on only a page view could price it). */
export const PUBLIC_COLD_PER_MIN = 20;
const cold = { at: 0, n: 0 };
function coldRead(now = Date.now()): boolean {
  if (now - cold.at >= 60_000) { cold.at = now; cold.n = 0; }
  if (cold.n >= PUBLIC_COLD_PER_MIN) return false;
  cold.n++;
  return true;
}
/** The public quote (the order ticket's price, every viewer of a token): armed tokens, majors and curve launches are
 *  read; another token from the market reader's cache, else a budgeted cold read (its first ask is answered, not only
 *  after a page loaded it). A read that misses its budget answers the last good price with its age (`ageS`), up to
 *  PUBLIC_STALE_MS old; null only when there has never been a price. */
export async function snPublicQuote(tokenIn: string, deps: { order?: typeof snOrderPrice; now?: () => number } = {}): Promise<{ priceUsd: number; mcapUsd: number; ageS?: number } | null> {
  const token = snKey(tokenIn);
  if (!token) return null;
  const order = deps.order ?? snOrderPrice;
  const now = deps.now ?? Date.now;
  const fresh = await (async () => {
    if (armedTokens.has(token) || CORE_TOKENS.some((c) => snKey(c.address) === token)) return order(token);
    const m = lastMarket(token);
    if (m && m.priceUsd > 0) return { priceUsd: m.priceUsd, mcapUsd: m.mcapUsd };
    // a known non-curve token: its market read only within the cold budget (a read already cached costs nothing)
    if ((notCurve.get(token) ?? 0) > now() && !priceMemo.has(token) && !coldRead(now())) return null;
    return order(token);
  })().catch(() => null);
  if (fresh && fresh.priceUsd > 0) {
    lastGood.set(token, { ...fresh, at: now() });
    return fresh;
  }
  const g = lastGood.get(token);
  if (g && now() - g.at <= PUBLIC_STALE_MS) return { priceUsd: g.priceUsd, mcapUsd: g.mcapUsd, ageS: Math.round((now() - g.at) / 1000) };
  return null;
}
/** For tests: the public quote's memory. */
export const snPublicQuoteResetForTests = () => { lastGood.clear(); cold.at = 0; cold.n = 0; priceMemo.clear(); notCurve.clear(); armedTokens = new Set(); };
export const snNotCurveForTests = (token: string, until: number) => notCurve.set(snKey(token), until);

/** Validate one leg and build the stored order (price seeds, the page that trades it, the Starknet size / leg). */
async function buildSnOrder(raw: SnInput): Promise<SnOrder> {
  let input: SnInput = { ...raw, chain: SN_ORDERS_CHAIN, maker: snKey(raw.maker), token: snKey(raw.token) };
  const err = validateSnCondition(input) ?? validateSnSize(input);
  if (err) refuse(err);
  // staged launch access: a buy order on a launch not yet open to this wallet is refused when placed, not left to fail
  // when it fires (selling is never gated)
  if (input.side === "buy") { const why = await stageBuyRefusal(input.token, input.maker); if (why) refuse(why, 403); }
  const q = await snOrderPrice(input.token).catch(() => null);
  const seed = q?.priceUsd ?? 0, seedMcap = q?.mcapUsd ?? 0;
  // a market-cap trigger with no market cap read here (a major, an unread supply, a slow read): placed on its price
  // from the page's own equivalent instead of refused (orderOps.snMcapFallback); what was typed is kept for the row
  const fb = snMcapFallback(input, seedMcap);
  if ("error" in fb) refuse(fb.error);
  const fromMcap = "fromMcap" in fb ? fb.fromMcap : undefined;
  input = (fb as { input: SnInput }).input;
  delete input.priceEq;
  if (input.kind === "move" && !((input.basis === "mcap" ? seedMcap : seed) > 0)) refuse("Couldn't read the current price to measure the move from. Try again in a moment.", 503);
  const order: SnOrder = newCondition(input, Date.now(), input.kind === "trailing" || input.kind === "move" || (input.kind === "dca" && input.dca?.twap) ? seed : 0, input.kind === "move" ? seedMcap : 0);
  // which page trades it: a bonding-curve token its curve page ("token"), anything else the terminal
  order.page = (await readCurve(input.token).catch(() => null)) ? "token" : "terminal";
  if (seed > 0) order.lastPriceUsd = seed;
  if (seedMcap > 0) order.lastMcapUsd = seedMcap;
  if (input.sizePct != null) order.sizePct = Math.round(Number(input.sizePct) * 100) / 100;
  if (input.role) order.role = input.role;
  if (fromMcap && fromMcap > 0) order.fromMcap = fromMcap;
  return order;
}

/** One CAS on the wallet's blob, then the watcher's mirror (a cancelled order leaves it with this same change). */
async function writeWallet<R>(maker: string, apply: (cur: SnOrder[]) => { next?: SnOrder[]; result: R }): Promise<R> {
  const after: { v: SnOrder[] | null } = { v: null };
  const r = await kvMutate<SnOrder[], R>(walletKey(maker), () => [], (cur) => {
    after.v = null;
    const out = apply(cur);
    if (out.next) after.v = out.next;
    return out;
  });
  if (after.v) await watch().changed(entryOf(maker), after.v);
  return r;
}
// (trimBook keeps a filled leg while its ladder has an open one: the legs after it are sized from it)
const keep = (cur: SnOrder[], add: SnOrder[] = []) => trimBook(cur, add, HISTORY_KEEP);
const room = (cur: SnOrder[], n: number) => { if (cur.filter(isActive).length + n > MAX_OPEN) refuse(`Cancel an order before placing more than ${MAX_OPEN} open orders.`); };

export async function placeSnCondition(raw: SnInput): Promise<SnOrder> {
  const order = await buildSnOrder(raw);
  delete order.role; // a lone order is not an OCO leg
  await writeWallet(order.maker, (cur) => { room(cur, 1); return { next: keep(cur, [order]), result: order }; });
  kick();
  return order;
}

/** TP / SL placed together (OCO): every leg validated, one group id, all written in ONE CAS (all or nothing). */
export async function placeSnGroup(makerIn: string, legsIn: SnInput[]): Promise<SnOrder[]> {
  const maker = snKey(makerIn);
  const legs = legsIn.map((l) => ({ ...l, maker, token: snKey(l.token) }));
  const err = validateSnGroup(legs);
  if (err) refuse(err);
  const orders: SnOrder[] = [];
  for (const l of legs) orders.push(await buildSnOrder(l));
  const fresh = `${maker}:g:${globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36)}`;
  // One ladder per token: legs added later (a chart "+ TP", a preset) JOIN the token's open ladder, so every share is
  // of the same position and the cap holds across them. Checked inside the write: two tabs can't both take the last 50%.
  await writeWallet(maker, (cur) => {
    room(cur, orders.length);
    const groupId = snJoinGroup(cur, orders[0].token) ?? fresh;
    const e = validateSnGroup(legs, cur.filter((o) => o.groupId === groupId));
    if (e) refuse(e);
    for (const o of orders) o.groupId = groupId;
    return { next: keep(cur, orders), result: orders };
  });
  kick();
  return orders;
}

export async function listSnConditions(maker: string): Promise<{ open: SnOrder[]; history: SnOrder[]; priceAt: Record<string, number>; now: number }> {
  const all = await kvLoad<SnOrder[]>(walletKey(maker), []);
  const open = all.filter(isActive).sort((a, b) => b.createdAt - a.createdAt);
  // memory only (no read): when the watcher last had a price for each token with an open order
  const priceAt: Record<string, number> = {};
  for (const o of open) if (o.kind !== "dca") priceAt[o.token] = priceSeenAt.get(o.token) ?? 0;
  return { open, history: all.filter((o) => !isActive(o)).sort((a, b) => b.updatedAt - a.updatedAt), priceAt, now: Date.now() };
}

/** One sender per fired order (orderOps "sending"): claim before the wallet opens, sent with the hash, release when
 *  the send did not happen or its transaction reverted, rearm a fired limit the market left. Each is ONE write. */
export async function sendSnCondition(maker: string, id: string, action: "claim" | "sent" | "release" | "rearm", a: { by?: string; hash?: string; note?: string } = {}): Promise<{ ok: boolean; why?: string; order: SnOrder | null }> {
  const by = String(a.by ?? "").slice(0, 40);
  if (action !== "rearm" && !by) refuse("Send the tab id.");
  const now = Date.now();
  const r = await writeWallet<{ ok: boolean; why?: string; order: SnOrder | null }>(maker, (cur) => {
    if (action === "claim") {
      const c = opClaim(cur, id, by, now);
      return c.ok ? { next: cur, result: { ok: true, order: c.o } } : { result: { ok: false, why: c.why, order: c.o ?? null } };
    }
    const hit = action === "sent" ? opSent(cur, id, by, String(a.hash ?? ""), now) : action === "release" ? opRelease(cur, id, by, now, { tx: a.hash, note: a.note }) : opRearm(cur, id, now);
    return hit ? { next: cur, result: { ok: true, order: hit } } : { result: { ok: false, why: "gone", order: cur.find((x) => x.id === id) ?? null } };
  });
  if (action === "rearm" && r.ok) kick();
  return r;
}

/** cancel: armed/triggered -> cancelled (out of the watcher in the same write: it can't fire after this returns).
 *  consume (after the user's trade landed): price kinds -> done with the tx and what it traded (read from the
 *  receipt), OCO siblings cancelled; a DCA round -> the next round. The last take-profit of a ladder under 100% reads
 *  the balance left first: nothing left = fully exited (the stop-loss goes); otherwise, or unread, the SL stays. */
/** Signed-ahead messages leave the server with their order. Awaited BEFORE a cancel is written: a cancel never
 *  reports success while the message is still held (a failed removal throws, the order stays open). */
const dropSigs = async (maker: string, ids: readonly string[]) => { if (SN_PRESIGNED_ENABLED && ids.length) await (await import("./presignedSubmit")).dropSnPresign(maker, ids); };

/** Keep the user's signed-ahead messages for one armed order (flag on only); the order gets the public terms. */
export async function presignSnCondition(maker: string, id: string, raw: unknown): Promise<SnOrder> {
  if (!SN_PRESIGNED_ENABLED) refuse("not found", 404);
  const book = await kvLoad<SnOrder[]>(walletKey(maker), []);
  const cur = book.find((x) => x.id === id);
  if (!cur || cur.status !== "armed") refuse("That order is no longer armed.", 409);
  const { storeSnPresign } = await import("./presignedSubmit");
  const pub = await storeSnPresign(maker, cur!, raw, new Set(book.filter(isActive).map((x) => x.id)));
  const r = await writeWallet<SnOrder | null>(maker, (c) => {
    const o = c.find((x) => x.id === id);
    if (!o || o.status !== "armed") return { result: null };
    o.presigned = pub; o.updatedAt = Date.now();
    return { next: c, result: o };
  });
  if (!r) { await dropSigs(maker, [id]); refuse("That order is no longer armed.", 409); }
  return r!;
}

export async function updateSnCondition(maker: string, id: string, action: "cancel" | "consume", fill: { hash?: string } = {}): Promise<SnOrder> {
  const now = Date.now();
  if (action === "cancel") await dropSigs(maker, [id]);
  let filled: string | undefined;
  let left: bigint | null = null;
  const book = action === "consume" ? await kvLoad<SnOrder[]>(walletKey(maker), []) : [];
  if (action === "consume" && ocoNeedsBalance(book, id)) {
    const tok = book.find((x) => x.id === id)!.token;
    try {
      const { snCall } = await import("./rpc");
      left = await snCall(tok, "balance_of", [snKey(maker)]).then((r) => BigInt(r[0]) + (BigInt(r[1] ?? "0x0") << 128n));
    } catch { left = null; /* unknown: the stop-loss stays armed */ }
  }
  if (action === "consume" && fill.hash && /^0x[0-9a-fA-F]{1,64}$/.test(fill.hash)) {
    const cur = book.find((x) => x.id === id);
    if (cur && cur.kind !== "dca") {
      // best effort: a node that hasn't indexed the receipt yet leaves "filled" unknown, never blocks the close
      try {
        const { snCall } = await import("./rpc");
        const dec = await snCall(cur.token, "decimals").then((r) => Number(BigInt(r[0])), () => 18);
        const { checkSnSliceReceipt } = await import("@/lib/server/starknet/sliceReceipt");
        const chk = await checkSnSliceReceipt(fill.hash, snKey(maker), cur.token, dec, cur.side);
        if (chk.ok) filled = (chk as { tokens: string }).tokens;
      } catch { /* unknown */ }
    }
  }
  const r = await writeWallet<SnOrder | null>(maker, (cur) => {
    // a send in flight with a hash: only THAT transaction closes the order (a second tab's stale consume can't)
    const o = cur.find((x) => x.id === id);
    if (action === "consume" && o?.sending?.tx && fill.hash && o.sending.tx.toLowerCase() !== fill.hash.toLowerCase()) return { result: o };
    const hit = action === "cancel" ? opCancel(cur, id, now) : opConsume(cur, id, now, { txHash: fill.hash, filled, left })?.o ?? null;
    return hit ? { next: cur, result: hit } : { result: cur.find((x) => x.id === id) ?? null };
  });
  if (!r) refuse("Order not found.", 404);
  if (action === "consume") await dropSigs(maker, [id]).catch(() => {});
  return r!;
}

/** Cancel all open orders (one token's, or every token's) in ONE write. */
export async function cancelAllSnConditions(maker: string, token?: string): Promise<{ cancelled: string[] }> {
  const t = token ? snKey(token) : undefined;
  if (SN_PRESIGNED_ENABLED) await dropSigs(maker, (await kvLoad<SnOrder[]>(walletKey(maker), [])).filter((o) => isActive(o) && (!t || o.token === t)).map((o) => o.id));
  const ids = await writeWallet<string[]>(maker, (cur) => { const ids = opCancelAll(cur, Date.now(), t); return ids.length ? { next: cur, result: ids } : { result: [] }; });
  return { cancelled: ids };
}

/** Edit price / amount = cancel + re-place in ONE write (the new order keeps its OCO group and leg). */
export async function replaceSnCondition(maker: string, id: string, raw: SnInput): Promise<SnOrder> {
  const next = await buildSnOrder({ ...raw, maker });
  delete next.role;
  const r = await writeWallet<SnOrder | null>(maker, (cur) => {
    const hit = opReplace(cur, id, next, Date.now());
    return hit ? { next: keep(cur), result: hit } : { result: null };
  });
  if (!r) refuse("That order already fired or closed: it can't be edited.", 409);
  await dropSigs(maker, [id]).catch(() => {}); // the edited order is a new one: its old signed size no longer applies
  kick();
  return r!;
}

/** The order fired but there was nothing to trade (nothing left to sell, no STRK for gas): closed with the reason. */
export async function failSnCondition(maker: string, id: string, reason: string): Promise<SnOrder> {
  const r = await writeWallet<SnOrder | null>(maker, (cur) => {
    const hit = opFail(cur, id, Date.now(), reason)?.o ?? null;
    return hit ? { next: cur, result: hit } : { result: cur.find((x) => x.id === id) ?? null };
  });
  if (!r) refuse("Order not found.", 404);
  return r!;
}

function alert(o: ConditionOrder) {
  void sendPush(o.maker, {
    title: `${orderKindLabel(o)} hit · $${o.symbol}`,
    body: `${o.reason || "Trigger crossed."} ${SN_PRESIGNED_ENABLED && (o as SnOrder).presigned?.length ? "Sending it now: no tap needed." : "Tap to sign."}`,
    url: o.page === "token" ? `${BASE}/starknet/curve/${o.token}?execute=${encodeURIComponent(o.id)}` : `${BASE}/terminal/${o.token}?chain=starknet&execute=${encodeURIComponent(o.id)}`,
    tag: o.id,
  });
  // signed ahead: the stored message goes to the fee service, once (lib/server/starknet/presignedSubmit.ts)
  if (SN_PRESIGNED_ENABLED && (o as SnOrder).presigned?.length) void import("./presignedSubmit").then((m) => m.submitSnPresigned(o)).catch(() => {});
}

/** A TWAP slice / DCA round came due (once per round): the one-tap sign alert. */
function sliceDue(o: ConditionOrder) {
  const d = o.dca!;
  void sendPush(o.maker, {
    title: `${Array.isArray(d.fills) ? "TWAP" : "DCA"} slice ${d.done + 1}/${d.rounds} due · $${o.symbol}`,
    body: `${o.side === "buy" ? "Buy" : "Sell"} now. Tap to sign.`,
    url: o.page === "token" ? `${BASE}/starknet/curve/${o.token}?execute=${encodeURIComponent(o.id)}` : `${BASE}/terminal/${o.token}?chain=starknet&execute=${encodeURIComponent(o.id)}`,
    tag: `${o.id}#${d.done}`,
  });
}

// ── the watcher (state on globalThis: the place / tick / stream routes are bundled separately) ──────────
const G = globalThis as { __unipadSnWatch?: ShardWatch };
function watch(): ShardWatch {
  return (G.__unipadSnWatch ??= new ShardWatch({ mutate: kvMutate, load: kvLoad }, {
    ...SN_WATCH_KEYS, // sn:cond2 shards; the old `sn:cond-index` array of makers is migrated
    // every price read is capped at 1.5 s (a slow token answers null this tick, never holds the others)
    price: async (_chain, token) => {
      const q = await snOrderPrice(token);
      return q ? { price: q.priceUsd, mcap: q.mcapUsd } : null;
    },
    alert,
    sliceDue,
    publishPrice: (chain, token, pm, seenAt) => busPrice({ chain, token, priceUsd: pm.price, mcapUsd: pm.mcap, seenAt }),
    publishOrder: busOrder,
    listened: () => busTokens().filter((k) => k.startsWith(`${SN_ORDERS_CHAIN}|`)),
  }));
}

/** One watcher pass (the boot's pinger calls it every 250 ms while armed, 1 s idle). */
export async function tickSnConditions(): Promise<{ wallets: number; evaluated: number; triggered: number; expired: number }> {
  const w = watch();
  const r = await w.tick();
  armedTokens = new Set(w.pricedTokens().map((k) => k.split("|")[1]));
  // server-sent orders are settled by their receipt from THIS tick (one hash per pass; no loop of its own)
  // (and a send the fee service did not answer is tried again from here: 2 s, 5 s, 15 s, then every 30 s)
  if (SN_PRESIGNED_ENABLED) void import("./presignedSubmit").then((m) => {
    const ws = [...w.book.wallets.values()] as { orders: SnOrder[] }[];
    void m.settleSnPresigned(m.pendingServerSends(ws));
    void m.retrySnPresigned(m.pendingRetries(ws, Date.now()));
  }).catch(() => {});
  return r;
}

export const snWatchStats = () => { const w = watch(); return { wallets: w.book.wallets.size, armed: w.book.armed, priceMissed: priceMissed.n, ...w.stats }; };

/** TWAP slices on Starknet (lib/live/twap.ts rules): a landed slice by its hash (the server reads the receipt first),
 *  a skipped slice, pause / resume. One CAS on the wallet's blob, then the mirror is updated like any other change. */
export async function twapSnAction(makerIn: string, id: string, action: "fill" | "skip" | "pause" | "resume", a: { hash?: string; round?: number; reason?: string } = {}): Promise<ConditionOrder> {
  const maker = snKey(makerIn);
  const T = await import("@/lib/live/twap");
  let fill: { tokens: string; priceUsd: number } | null = null;
  if (action === "fill") {
    const cur = (await kvLoad<ConditionOrder[]>(walletKey(maker), [])).find((x) => x.id === id);
    if (!cur || cur.kind !== "dca") refuse("Order not found.", 404);
    const { snCall } = await import("./rpc");
    const dec = await snCall(cur!.token, "decimals").then((r) => Number(BigInt(r[0])), () => 18);
    const { checkSnSliceReceipt } = await import("@/lib/server/starknet/sliceReceipt");
    const chk = await checkSnSliceReceipt(String(a.hash ?? ""), maker, cur!.token, dec, cur!.side);
    if (!chk.ok) refuse(chk.error, chk.retry ? 409 : 400);
    const q = await snOrderPrice(cur!.token).catch(() => null);
    fill = { tokens: (chk as { tokens: string }).tokens, priceUsd: q?.priceUsd ?? 0 };
  }
  const after: { v: ConditionOrder[] | null } = { v: null };
  const r = await kvMutate<ConditionOrder[], { o: ConditionOrder; err?: string } | null>(walletKey(maker), () => [], (cur) => {
    after.v = null;
    const o = cur.find((x) => x.id === id);
    if (!o) return { result: null };
    let changed = false;
    let err: string | undefined;
    if (action === "fill") { const f = T.applyFill(o, { hash: String(a.hash), ...fill! }); if (f.ok) changed = true; else err = f.error; }
    else if (action === "skip") changed = Date.now() >= (o.dca?.nextAt ?? Infinity) && T.applySkip(o, Number(a.round), a.reason || "Skipped.");
    else changed = T.applyPause(o, action === "pause");
    if (!changed) return { result: { o, err } };
    after.v = cur;
    return { next: cur, result: { o } };
  });
  if (!r) refuse("Order not found.", 404);
  if (r!.err) refuse(r!.err, 409);
  if (after.v) await watch().changed(entryOf(maker), after.v);
  return r!.o;
}
