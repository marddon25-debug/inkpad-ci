// STARKNET ORDER BOOK OPERATIONS (pure, no I/O; shared by the server's KV mutations, the page and the tests).
// The shared trigger engine (lib/live/conditionTypes) stays untouched: these are the Starknet-only extras stored
// on the same order objects:
//   - size: `sizePct` = a % of the position read at fire time (sell), else the exact `amount`; either way the size
//     is re-checked against the live balance when the order fires (never more than held; a buy keeps the gas reserve)
//   - OCO groups: TP and SL legs placed together share `groupId`. A stop-loss filling cancels every other leg; a
//     take-profit filling leaves the other TPs (a ladder) and the SL armed. Once no TP is left, the SL is cancelled
//     only if the position is fully exited: the filled TPs summed to 100%, or nothing is left to sell. A 40 / 30
//     ladder keeps the SL armed for the last 30% (it cancelled the SL and left that 30% unprotected). A TP's % is of
//     the position it was placed against: at fire time it sells its share of what the group's filled TPs left
//     (tpLivePct), so 50 / 50 sells half, then the rest (it sold 50% + 25%).
//   - inputs: parseOrderNum (one strict reader for every order field); the page's own trigger check (snLocalFired),
//     the limit band a fired limit order trades inside (snLimitMiss), and the page's executed-order marks
//   - outcome: `filled` (tokens / STRK actually traded, read from the receipt), `txHash`, `failReason`
//   - cancel all / edit (= the old order cancelled and the new one placed in ONE write, so it never fires twice)
import { evaluateCondition, type ConditionInput, type ConditionOrder } from "../live/conditionTypes";

export type SnRole = "tp" | "sl";
export interface SnExtra {
  /** Sell orders: the % of the position (1..100) sold at fire time. Absent = the exact `amount`. */
  sizePct?: number;
  /** TP / SL legs placed together (OCO). */
  groupId?: string;
  role?: SnRole;
  /** What the trade actually moved (token units on a sell, STRK on a buy), from the receipt. */
  filled?: string;
  txHash?: string;
  /** Why it closed without trading (nothing left to sell, not enough STRK, expired…). */
  failReason?: string;
  /** Why it was cancelled (by you, edited, OCO sibling filled). */
  cancelReason?: string;
  /** A tab is sending this order's trade right now (opClaim): no other tab or device sends it meanwhile. `tx` once
   *  the wallet returned a hash: from then on only that transaction's receipt settles the order (never a second send). */
  sending?: { by: string; at: number; tx?: string };
  /** The market cap the user typed, when the order was stored on its price because no market cap could be read. */
  fromMcap?: number;
  /** Why the last send did not go through (kept on the still-open order, shown in the list). */
  sendNote?: string;
  /** Signed ahead (lib/starknet/presigned.ts): the PUBLIC terms only. The signed messages are stored apart. */
  presigned?: { amountRaw: string; minOutRaw: string; feeRaw: string; gasToken: string; before: number; afterTps?: number }[];
}
export type SnOrder = ConditionOrder & SnExtra;
/** `priceEq`: the page's own USD-price equivalent of a market-cap trigger ({limit, tp, sl}), sent beside it so an
 *  order can still be placed, on its price, when the server has no market cap for the token (snMcapFallback). */
export type SnInput = ConditionInput & { sizePct?: number; role?: SnRole; priceEq?: { limit?: number; tp?: number; sl?: number } };

/**
 * A market-cap trigger on a token whose market cap the server can't read. It was refused ("set the trigger on its
 * price instead"), a dead end on every such token. Now: with the page's price equivalent it becomes the SAME trigger
 * on the price (stored on price basis, `fromMcap` keeps what was typed, for the row); a % move just measures the
 * price instead. Only an old page that sent no equivalent is still told to use the price.
 * Returns the input to store and what was typed, or the reason it can't be placed.
 */
export function snMcapFallback(input: SnInput, seedMcap: number): { input: SnInput; fromMcap?: number } | { error: string } {
  if (input.basis !== "mcap" || input.kind === "dca" || input.kind === "trailing" || seedMcap > 0) return { input };
  if (input.kind === "move") return { input: { ...input, basis: "price" } };
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e12;
  const e = input.priceEq ?? {};
  if (input.kind === "bracket") {
    if (!ok(e.tp) || !ok(e.sl) || e.tp <= e.sl) return { error: SN_MCAP_UNREAD };
    return { input: { ...input, basis: "price", tpPrice: e.tp, slPrice: e.sl }, fromMcap: Number(input.tpPrice) };
  }
  if (!ok(e.limit)) return { error: SN_MCAP_UNREAD };
  return { input: { ...input, basis: "price", limitPrice: e.limit }, fromMcap: Number(input.limitPrice) };
}
export const SN_MCAP_UNREAD = "This token's market cap can't be read: set the trigger on its price instead.";
/** The price equivalent of a market-cap figure, from a price and market cap read together (0 = can't tell). */
export const snPriceEq = (mcapValue: number | undefined, priceUsd: number | undefined, mcapUsd: number | undefined): number =>
  Number(mcapValue) > 0 && Number(priceUsd) > 0 && Number(mcapUsd) > 0 ? (Number(mcapValue) * Number(priceUsd)) / Number(mcapUsd) : 0;
/** Which basis a ticket may use: market cap only while the page has one (never a chip that leads to a refusal). */
export const snBasisFor = (pref: "price" | "mcap", q: { priceUsd: number; mcapUsd: number } | null | undefined): "price" | "mcap" => (pref === "mcap" && q && q.priceUsd > 0 && q.mcapUsd > 0 ? "mcap" : "price");

export const SN_MAX_LEGS = 6;
/** Open legs one token's ladder can hold in all (legs added later join it). */
export const SN_MAX_GROUP = 10;
const isActive = (o: ConditionOrder) => o.status === "armed" || o.status === "triggered";

/** Size rules on top of the shared validator: a % size is a sell, 1..100. */
export function validateSnSize(i: { side: string; sizePct?: unknown; role?: unknown }): string | null {
  if (i.sizePct != null) {
    const p = Number(i.sizePct);
    if (i.side !== "sell") return "A % of position size is for sells; a buy spends an exact STRK amount.";
    if (!Number.isFinite(p) || p < 1 || p > 100) return "Size: 1% to 100% of your position.";
  }
  if (i.role != null && i.role !== "tp" && i.role !== "sl") return "Leg: take-profit or stop-loss.";
  return null;
}

/** A TP / SL group: 1..6 sell legs on one token, the take-profits' sizes at most 100% together, one SL at most. */
export function validateSnGroup(legs: SnInput[], existing: readonly ShareLeg[] = []): string | null {
  if (!Array.isArray(legs) || legs.length < 1) return "Add a take-profit or a stop-loss.";
  if (legs.length > SN_MAX_LEGS) return `At most ${SN_MAX_LEGS} legs in one group.`;
  const tok = String(legs[0].token).toLowerCase();
  for (const l of legs) {
    if (String(l.token).toLowerCase() !== tok) return "Every leg must be on the same token.";
    if (l.side !== "sell") return "Take-profit and stop-loss legs are sells.";
    if (l.role !== "tp" && l.role !== "sl") return "Each leg is a take-profit or a stop-loss.";
    if (l.role === "tp" && l.kind !== "limit") return "A take-profit leg is a limit sell.";
    if (l.role === "sl" && l.kind !== "stop" && l.kind !== "trailing") return "A stop-loss leg is a stop or trailing sell.";
  }
  // the ladder's legs that still count: open ones and the ones that already sold their share
  const held = existing.filter((x) => x.status === "armed" || x.status === "triggered" || x.status === "done");
  const open = held.filter((x) => x.status !== "done");
  if (open.length + legs.length > SN_MAX_GROUP) return `At most ${SN_MAX_GROUP} open take-profit and stop-loss orders on one token.`;
  for (const role of ["tp", "sl"] as const) {
    const add = legs.filter((l) => l.role === role);
    if (!add.length) continue;
    const pct = [...held.filter((x) => x.role === role), ...add].reduce((s, l) => s + (Number(l.sizePct) || 0), 0);
    if (pct > 100.0001) return `${role === "tp" ? "Take-profit" : "Stop-loss"} sizes add up to ${Math.round(pct)}%: at most 100% of the position.`;
  }
  // every take-profit above every fixed stop-loss (same basis only: a price is not compared with a market cap)
  const px = (l: { limitPrice?: number; basis?: string }) => ({ p: Number(l.limitPrice), b: l.basis === "mcap" ? "mcap" : "price" });
  const tps = [...open.filter((x) => x.role === "tp"), ...legs.filter((l) => l.role === "tp")].map(px);
  const sls = [...open.filter((x) => x.role === "sl" && x.kind === "stop"), ...legs.filter((l) => l.role === "sl" && l.kind === "stop")].map(px);
  if (tps.some((t) => sls.some((s) => s.b === t.b && t.p > 0 && s.p > 0 && t.p <= s.p))) return "Every take-profit must be above the stop-loss.";
  return null;
}

/** A ladder leg as the share rules read it. */
export type ShareLeg = Pick<SnOrder, "id" | "groupId" | "role" | "status" | "sizePct"> & Partial<Pick<SnOrder, "kind" | "limitPrice" | "basis" | "token">>;
/** The ladder new TP / SL legs on `token` join: the group of this wallet's open legs there (the newest), or none. One
 *  ladder per token, so every leg's share is of the same position and the shares can be capped at 100% together. */
export function snJoinGroup(orders: readonly SnOrder[], token: string): string | undefined {
  const t = token.toLowerCase();
  let best: SnOrder | undefined;
  for (const o of orders) if (o.groupId && o.role && isActive(o) && o.token.toLowerCase() === t && (!best || o.createdAt > best.createdAt)) best = o;
  return best?.groupId;
}
/** The share of the position (0..100) a side of `token`'s ladder can still take: 100 minus its open and filled legs. */
export function snShareLeft(orders: readonly SnOrder[], token: string, role: SnRole): number {
  const g = snJoinGroup(orders, token);
  if (!g) return 100;
  const used = orders.filter((o) => o.groupId === g && o.role === role && (isActive(o) || o.status === "done")).reduce((s, o) => s + (Number(o.sizePct) || 0), 0);
  return Math.max(0, Math.round((100 - used) * 100) / 100);
}

/** What stays in a wallet's blob: every open order, the newest `keepN` closed ones, and ANY closed leg whose ladder
 *  still has an open leg (a filled take-profit sizes the legs after it: trimmed away, TP2 of a 50 / 50 sold 50% of
 *  what was left instead of all of it). */
export function trimBook(cur: readonly SnOrder[], add: readonly SnOrder[] = [], keepN = 30): SnOrder[] {
  const live = new Set([...cur, ...add].filter((o) => isActive(o) && o.groupId).map((o) => o.groupId));
  const closed = cur.filter((o) => !isActive(o));
  const recent = new Set(closed.slice(-keepN));
  return [...cur.filter(isActive), ...closed.filter((o) => recent.has(o) || (o.groupId && live.has(o.groupId))), ...add];
}

/** cancel: one order (armed / fired) -> cancelled, gone from the watcher with the same write. */
export function opCancel(orders: SnOrder[], id: string, now: number, why = "Cancelled by you."): SnOrder | null {
  const o = orders.find((x) => x.id === id);
  if (!o || !isActive(o)) return null;
  o.status = "cancelled"; o.cancelReason = why; o.updatedAt = now; delete o.reason; delete o.sending; delete o.sendNote;
  return o;
}

/** Cancel all (optionally one token's): every armed / fired order -> cancelled. Returns the ids. */
export function opCancelAll(orders: SnOrder[], now: number, token?: string): string[] {
  const t = token ? token.toLowerCase() : "";
  const ids: string[] = [];
  for (const o of orders) if (isActive(o) && (!t || o.token.toLowerCase() === t)) { opCancel(orders, o.id, now); ids.push(o.id); }
  return ids;
}

/** A take-profit ladder that sold at least this % of the position has fully exited it (the margin absorbs float sums
 *  of fractional sizes, the same slack validateSnGroup gives the 100% cap). */
const FULL_EXIT_PCT = 100 - 1e-6;
/** The % of the position a group's filled take-profits sold: each its own `sizePct` of the position the group was
 *  placed against (tpLivePct sized each one from what the earlier legs left). `done` counts even before it closes. */
export function tpSoldPct(orders: readonly LadderLeg[], groupId: string, done?: Pick<SnOrder, "id" | "sizePct">, role: SnRole = "tp"): number {
  const filled = orders.filter((x) => x.id !== done?.id && x.groupId === groupId && x.role === role && x.status === "done");
  return filled.reduce((s, x) => s + (Number(x.sizePct) || 0), done ? Number(done.sizePct) || 0 : 0);
}

/** The OCO rule after `done` filled: the siblings to cancel. A stop-loss filling voids the take-profits. A take-profit
 *  filling leaves the other TPs and the SL armed; once no TP is left, the SL goes only when the position is fully
 *  exited: the filled TPs summed to 100%, or `left` (the token balance after the trade, when known) is zero.
 *  Otherwise the SL stays armed for what remains (it sells its % of what is held when it fires). */
export function ocoSiblings(orders: SnOrder[], done: SnOrder, left?: bigint | null): SnOrder[] {
  if (!done.groupId) return [];
  const sib = orders.filter((o) => o.id !== done.id && o.groupId === done.groupId && isActive(o));
  if (done.role === "sl") {
    // a ladder of stop-losses (50 / 50): the rest of it, and the take-profits, stay until the stops sold everything
    if (sib.some((o) => o.role === "sl")) return left === 0n ? sib : [];
    // the last (or only) stop-loss: the position is closed when the stops summed to 100% or nothing is left. A lone
    // stop under 100% with the balance unread closes the group too (the rule before stop ladders existed).
    const sold = tpSoldPct(orders, done.groupId, done, "sl");
    const ladder = orders.some((o) => o.id !== done.id && o.groupId === done.groupId && o.role === "sl");
    return sold >= FULL_EXIT_PCT || left === 0n || !ladder || left == null ? sib : [];
  }
  if (done.role === "tp") {
    if (sib.some((o) => o.role === "tp")) return []; // the rest of the ladder (and the SL) stay armed
    return tpSoldPct(orders, done.groupId, done) >= FULL_EXIT_PCT || left === 0n ? sib : [];
  }
  return [];
}

/** Whether consuming `id` leaves the stop-loss to the balance: the last open take-profit of a ladder under 100%, with
 *  a stop-loss still armed. Only then is the balance after the trade worth a read (nothing left = fully exited). */
export function ocoNeedsBalance(orders: readonly SnOrder[], id: string): boolean {
  const o = orders.find((x) => x.id === id);
  if (!o || !isActive(o) || !o.role || !o.groupId) return false;
  const sib = orders.filter((x) => x.id !== o.id && x.groupId === o.groupId && isActive(x));
  if (!sib.length) return false;
  // the last stop-loss of a stop ladder under 100%: the take-profits stay only if something is left
  if (o.role === "sl") return !sib.some((x) => x.role === "sl") && orders.some((x) => x.id !== o.id && x.groupId === o.groupId && x.role === "sl") && tpSoldPct(orders, o.groupId, o, "sl") < FULL_EXIT_PCT;
  return !sib.some((x) => x.role === "tp") && sib.some((x) => x.role === "sl") && tpSoldPct(orders, o.groupId, o) < FULL_EXIT_PCT;
}

/** consume: the user's trade for this order landed. Price kinds close (Filled / Partly filled, with the tx); a DCA
 *  round arms the next one. OCO siblings are cancelled in the same write. `left` = the token balance after the trade
 *  when the server could read it (null / absent = unknown: a ladder under 100% then keeps its stop-loss). Returns the
 *  order and the ids cancelled. */
export function opConsume(orders: SnOrder[], id: string, now: number, fill: { txHash?: string; filled?: string; left?: bigint | null } = {}): { o: SnOrder; cancelled: string[] } | null {
  const o = orders.find((x) => x.id === id);
  if (!o || !isActive(o)) return null;
  if (o.kind === "dca" && o.dca) {
    o.dca.done += 1;
    o.dca.nextAt = now + o.dca.everyMs;
    if (o.dca.done >= o.dca.rounds) o.status = "done";
  } else o.status = "done";
  if (fill.txHash) o.txHash = fill.txHash;
  if (fill.filled) o.filled = fill.filled;
  o.updatedAt = now;
  delete o.reason; delete o.sending; delete o.sendNote;
  const cancelled: string[] = [];
  if (o.status === "done") {
    const why = o.role === "sl" ? "Stop-loss filled (OCO)." : o.groupId && tpSoldPct(orders, o.groupId, o) >= FULL_EXIT_PCT ? "Last take-profit filled (OCO)." : "Position closed (OCO).";
    for (const s of ocoSiblings(orders, o, fill.left)) { opCancel(orders, s.id, now, why); cancelled.push(s.id); }
  }
  return { o, cancelled };
}

/** fail: the order fired but there was nothing to trade (nothing left to sell, no STRK for gas…): closed, with why.
 *  A stop-loss that failed because the position is gone takes its group with it. */
export function opFail(orders: SnOrder[], id: string, now: number, reason: string): { o: SnOrder; cancelled: string[] } | null {
  const o = orders.find((x) => x.id === id);
  if (!o || !isActive(o)) return null;
  o.status = "cancelled"; o.failReason = reason.slice(0, 160); o.updatedAt = now; delete o.reason; delete o.sending; delete o.sendNote;
  const cancelled: string[] = [];
  if (o.groupId && /nothing left/i.test(reason)) for (const s of orders) if (s.id !== o.id && s.groupId === o.groupId && isActive(s)) { opCancel(orders, s.id, now, "Position closed (OCO)."); cancelled.push(s.id); }
  return { o, cancelled };
}

/** edit = cancel + re-place in ONE write: the old order is cancelled ("Edited") and `next` (built by the caller from
 *  the edited input) takes its group and leg, so a TP / SL stays in its OCO group. */
export function opReplace(orders: SnOrder[], id: string, next: SnOrder, now: number): SnOrder | null {
  const old = orders.find((x) => x.id === id);
  if (!old || old.status !== "armed") return null; // a fired order is executed or cancelled, not edited
  if (old.token.toLowerCase() !== next.token.toLowerCase()) return null;
  opCancel(orders, id, now, "Edited: replaced by a new order.");
  if (old.groupId) { next.groupId = old.groupId; next.role = old.role; }
  // an edit keeps the order's deadline: it restarted the full duration on every edit (a price order only; a DCA
  // schedule's end follows its rounds)
  if (next.kind !== "dca") next.expiresAt = old.expiresAt;
  orders.push(next);
  return next;
}

// ── fire-time size ───────────────────────────────────────────────────────────────────────────────────────────
const pow10 = (n: number) => 10n ** BigInt(n);
/** A plain decimal string -> raw units (truncates past `decimals`). */
export function toRaw(amount: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(amount).trim());
  if (!m) return 0n;
  return BigInt(m[1]) * pow10(decimals) + BigInt(((m[2] ?? "") + "0".repeat(decimals)).slice(0, decimals) || "0");
}
export function fromRaw(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals), f = decimals ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return f ? `${i}.${f}` : i;
}

type LadderLeg = Pick<SnOrder, "id" | "groupId" | "role" | "status" | "sizePct">;
/** A take-profit's % of the position it was placed against, as a % of what is held NOW: its share of what the
 *  group's filled take-profits left, `sizePct / (100 - filled TP %) x 100`, at most 100. 50 / 50 -> 50%, then 100%
 *  of the rest (it sold 50% of the remainder: 50% + 25%, and the OCO then cancelled the stop-loss on the last 25%).
 *  A stop-loss, or a leg with no group, keeps its own % (of what is held when it fires). */
export function tpLivePct(o: Pick<SnOrder, "sizePct" | "role" | "groupId"> & { id?: string }, all: readonly LadderLeg[]): number {
  const own = Number(o.sizePct) || 0;
  if (!o.role || !o.groupId) return own;
  const sold = all
    .filter((x) => x.id !== o.id && x.groupId === o.groupId && x.role === o.role && x.status === "done")
    .reduce((s, x) => s + (Number(x.sizePct) || 0), 0);
  const left = 100 - sold;
  return left <= 0 ? 100 : Math.min(100, (own / left) * 100);
}

/** The % of what is held NOW an open sell order sells when it fires, sized the way snFireSize will (the chart line's
 *  drag readout): a % order by tpLivePct (a take-profit = its share of what the group's filled TPs left: TP2 of a
 *  40 / 30 ladder after TP1 filled = 50%), an exact amount as its share of `held` (at most 100). A buy, or an exact
 *  amount with nothing held = undefined (unknown). */
export function snSellPctNow(o: Pick<SnOrder, "side" | "amount" | "sizePct"> & Partial<Pick<SnOrder, "id" | "role" | "groupId">>, ladder: readonly LadderLeg[], held: number): number | undefined {
  if (o.side !== "sell") return undefined;
  if (o.sizePct) return tpLivePct(o, ladder);
  return held > 0 ? Math.min(100, (Number(o.amount) / held) * 100) : undefined;
}

export interface FireSize { ok: boolean; raw: bigint; amount: string; partial: boolean; reason?: string }
/** The size an order trades NOW: a sell = its % of the live token balance (or its exact amount), never more than
 *  held, and STRK must cover the gas; a buy = its STRK amount, never touching the gas reserve. `partial` = less than
 *  the order asked for (shown as "Partly filled"). `ladder` = the wallet's orders (open and closed): a take-profit
 *  is then sized by tpLivePct, its share of what the group's filled take-profits left. */
export function snFireSize(
  o: Pick<SnOrder, "side" | "amount" | "sizePct"> & Partial<Pick<SnOrder, "id" | "role" | "groupId">>,
  p: { tokenRaw: bigint; strkRaw: bigint; decimals: number; reserveRaw: bigint; gasRaw: bigint; ladder?: readonly LadderLeg[] },
): FireSize {
  if (o.side === "sell") {
    if (p.strkRaw < p.gasRaw) return { ok: false, raw: 0n, amount: "0", partial: false, reason: "Not enough STRK to pay the gas." };
    const pct = o.sizePct ? (p.ladder ? tpLivePct(o, p.ladder) : o.sizePct) : 0;
    // to 1e-6 %: a ladder's 33 / 67 = 49.2537...% is not cut to 49.25%
    const want = o.sizePct ? (p.tokenRaw * BigInt(Math.round(pct * 1e6))) / 100_000_000n : toRaw(o.amount, p.decimals);
    const raw = want < p.tokenRaw ? want : p.tokenRaw;
    if (raw <= 0n) return { ok: false, raw: 0n, amount: "0", partial: false, reason: "Nothing left to sell." };
    // a % order sizes from the live balance, so it is never "partial"; an exact one is when the balance is short
    return { ok: true, raw, amount: fromRaw(raw, p.decimals), partial: !o.sizePct && raw < want };
  }
  const want = toRaw(o.amount, 18);
  const free = p.strkRaw > p.reserveRaw ? p.strkRaw - p.reserveRaw : 0n;
  const raw = want < free ? want : free;
  if (raw <= 0n) return { ok: false, raw: 0n, amount: "0", partial: false, reason: `Not enough STRK (keeps ${fromRaw(p.reserveRaw, 18)} STRK for gas).` };
  return { ok: true, raw, amount: fromRaw(raw, 18), partial: raw < want };
}

// ── order inputs ─────────────────────────────────────────────────────────────────────────────────────────────
const SUFFIX: Record<string, number> = { k: 3, m: 6, b: 9 };
/** A number typed into an order field: digits with one point, an optional exponent ("1.6e-7") and K / M / B
 *  (thousand / million / billion: "50K" = 50,000). Commas, spaces and "$" are ignored; `signed` takes a leading
 *  + / - (a % move), `pct` a trailing "%". Anything else is NaN, which the form refuses with a message: the old
 *  readers stripped what they didn't like and kept going ("1.6042e-7" read as 1.60427, "50K" as 50, "9.9e-8" as null). */
export function parseOrderNum(v: string | number, opts: { signed?: boolean; pct?: boolean } = {}): number {
  if (typeof v === "number") return v;
  let s = String(v ?? "").replace(/[,\s$]/g, "");
  if (opts.pct) s = s.replace(/%$/, "");
  let sign = 1;
  if (opts.signed && /^[+\-−]/.test(s)) { sign = s[0] === "+" ? 1 : -1; s = s.slice(1); }
  const m = /^(\d*\.?\d+(?:e-?\d+)?)([kmb])?$/i.exec(s);
  if (!m) return NaN;
  const exp = m[2] ? SUFFIX[m[2].toLowerCase()] : 0;
  // "1.1M" through the exponent ("1.1e6"), never 1.1 * 1e6 (= 1100000.0000000002)
  return sign * (!exp ? Number(m[1]) : /e/i.test(m[1]) ? Number(m[1]) * 10 ** exp : Number(`${m[1]}e${exp}`));
}

// ── the page's own trigger check and what it offers ──────────────────────────────────────────────────────────
type Quote = { priceUsd: number; mcapUsd: number };
/** The page's trigger check on the watcher's prints: armed orders whose trigger crossed -> why. A market-cap order
 *  waits for a market-cap read (the server's effectivePm rule): an unread supply prints mcap 0, and judging it on
 *  price x the launch supply fired false stop-losses. */
export function snLocalFired(orders: readonly ConditionOrder[], quoteOf: (token: string) => Quote | null | undefined, now: number): Record<string, string> {
  const fired: Record<string, string> = {};
  for (const o of orders) {
    const q = quoteOf(o.token);
    if (o.status !== "armed" || !q || !(q.priceUsd > 0)) continue;
    if (o.basis === "mcap" && !(q.mcapUsd > 0)) continue;
    const e = evaluateCondition(o, q.priceUsd, now, q.mcapUsd > 0 ? q.mcapUsd : undefined);
    if (e.fire) fired[o.id] = e.reason ?? "Trigger crossed.";
  }
  return fired;
}
/** A fired order the page still offers: until its deadline (the watcher expires it then; it was offered forever). */
export const snFiredLive = (o: Pick<ConditionOrder, "status" | "expiresAt">, now: number): boolean => o.status === "triggered" && now < o.expiresAt;

/** A fired LIMIT order trades only while the market is inside its limit, slippage included: a buy limit L up to
 *  L x (1 + slippage), a sell limit (a take-profit too) down to L x (1 - slippage), on the order's own basis. null =
 *  go; otherwise the figure now (0 = not read: refused too) and the bound it is past. A stop is a market order once
 *  hit: never refused here. */
export function snLimitMiss(o: Pick<SnOrder, "kind" | "side" | "limitPrice" | "basis" | "slippageBps">, q: Quote | null | undefined): { now: number; bound: number; basis: "price" | "mcap" } | null {
  const lim = Number(o.limitPrice);
  if (o.kind !== "limit" || !(lim > 0)) return null;
  const basis = o.basis === "mcap" ? "mcap" : "price";
  const slip = Math.max(0, Number(o.slippageBps) || 0) / 10_000;
  const bound = o.side === "buy" ? lim * (1 + slip) : lim * (1 - slip);
  const cur = q ? (basis === "mcap" ? q.mcapUsd : q.priceUsd) : 0;
  if (!(cur > 0)) return { now: 0, bound, basis };
  return (o.side === "buy" ? cur > bound : cur < bound) ? { now: cur, bound, basis } : null;
}

// ── executed-order marks (the page's own record, so a sent order is never offered twice) ─────────────────────
export interface ExecMark { id: string; tx: string }
const EXEC_MAX = 200;
/** The stored marks; the old list of bare ids still reads (with no tx). Junk = none. */
export function readExecMarks(raw: string | null | undefined): ExecMark[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    if (!Array.isArray(v)) return [];
    const out: ExecMark[] = [];
    for (const x of v) {
      if (typeof x === "string" && x) out.push({ id: x, tx: "" });
      else if (x && typeof x === "object" && typeof x.id === "string" && x.id) out.push({ id: x.id, tx: typeof x.tx === "string" ? x.tx : "" });
    }
    return out.slice(-EXEC_MAX);
  } catch { return []; }
}
export const addExecMark = (m: readonly ExecMark[], id: string, tx: string): ExecMark[] => [...m.filter((x) => x.id !== id), { id, tx }].slice(-EXEC_MAX);
export const dropExecMark = (m: readonly ExecMark[], id: string): ExecMark[] => m.filter((x) => x.id !== id);

// ── the state a person reads ─────────────────────────────────────────────────────────────────────────────────
export type SnStateLabel = "Active" | "Triggered" | "Sending" | "Filled" | "Partly filled" | "Cancelled" | "Failed";
export function snOrderState(o: SnOrder): { label: SnStateLabel; detail?: string; tone: "live" | "warn" | "ok" | "mut" | "bad" } {
  const twapFills = o.kind === "dca" && Array.isArray(o.dca?.fills) ? o.dca!.fills!.length : null;
  if (o.status === "armed") return twapFills ? { label: "Partly filled", detail: `${twapFills}/${o.dca!.rounds} slices, still running`, tone: "live" } : { label: "Active", tone: "live" };
  if (isActive(o) && o.sending && (o.sending.tx || Date.now() - o.sending.at < SN_CLAIM_MS)) return { label: "Sending", detail: o.sending.tx ? "Sent: waiting for the receipt." : "Confirm in your wallet.", tone: "warn" };
  if (o.status === "triggered") return { label: "Triggered", detail: o.sendNote ?? o.reason, tone: "warn" };
  if (o.status === "done") {
    if (twapFills !== null && twapFills < (o.dca?.rounds ?? 0)) return { label: "Partly filled", detail: `${twapFills}/${o.dca!.rounds} slices`, tone: "ok" };
    const asked = Number(o.amount), got = Number(o.filled);
    if (o.filled && o.side === "sell" && !o.sizePct && got > 0 && got < asked * 0.999) return { label: "Partly filled", detail: `${o.filled} of ${o.amount}`, tone: "ok" };
    return { label: "Filled", tone: "ok" };
  }
  if (o.status === "expired") return { label: "Failed", detail: o.triggeredAt ? "Fired, but not executed before it expired." : "Expired before it fired.", tone: "bad" };
  if (o.failReason) return { label: "Failed", detail: o.failReason, tone: "bad" };
  return { label: "Cancelled", detail: o.cancelReason, tone: "mut" };
}

// ── sending: one sender per fired order, settled by one transaction ──────────────────────────────────────────
// A fired order is sent by exactly one tab: it CLAIMS the order (a compare-and-set on the wallet's blob), sends,
// records the hash, and the receipt settles it. A second tab, a second device or a double tap finds the claim and
// sends nothing. A claim with no hash lapses after SN_CLAIM_MS (the wallet prompt was abandoned); a claim WITH a hash
// never lapses: only that transaction's receipt releases it (reverted) or closes the order (landed). So a retry after
// a failed send is safe, and nothing sells twice.
/** How long a claim with no transaction holds the order (a wallet prompt left open, a closed tab). */
export const SN_CLAIM_MS = 90_000;
export type ClaimResult = { ok: true; o: SnOrder } | { ok: false; why: "gone" | "held"; o?: SnOrder };
/** Is a send in flight right now (by anyone)? */
export const snSendLive = (o: Pick<SnOrder, "sending">, now: number): boolean => !!o.sending && (!!o.sending.tx || now - o.sending.at < SN_CLAIM_MS);
export function opClaim(orders: SnOrder[], id: string, by: string, now: number): ClaimResult {
  const o = orders.find((x) => x.id === id);
  if (!o || !isActive(o) || now >= o.expiresAt) return { ok: false, why: "gone", o };
  if (o.sending && o.sending.by !== by && snSendLive(o, now)) return { ok: false, why: "held", o };
  if (o.sending?.by === by && o.sending.tx) return { ok: false, why: "held", o }; // this tab's own send is still unsettled
  o.sending = { by, at: now }; o.updatedAt = now; delete o.sendNote;
  return { ok: true, o };
}
/** The wallet returned a hash: from here only its receipt settles the order. */
export function opSent(orders: SnOrder[], id: string, by: string, tx: string, now: number): SnOrder | null {
  const o = orders.find((x) => x.id === id);
  if (!o || !isActive(o) || !/^0x[0-9a-fA-F]{1,64}$/.test(tx)) return null;
  if (o.sending && o.sending.by !== by && snSendLive(o, now)) return null;
  o.sending = { by, at: now, tx }; o.updatedAt = now;
  return o;
}
/** The send did not happen (rejected, quote failed) or its transaction reverted: the order is free again, with why.
 *  `tx` must match a recorded hash (any tab may report that transaction's revert); with no hash only the claimer. */
export function opRelease(orders: SnOrder[], id: string, by: string, now: number, a: { tx?: string; note?: string } = {}): SnOrder | null {
  const o = orders.find((x) => x.id === id);
  if (!o || !o.sending) return null;
  if (o.sending.tx ? o.sending.tx.toLowerCase() !== String(a.tx ?? "").toLowerCase() : o.sending.by !== by) return null;
  delete o.sending;
  if (a.note) o.sendNote = a.note.slice(0, 160); else delete o.sendNote;
  o.updatedAt = now;
  return o;
}
/** A fired LIMIT order the market has left (snLimitMiss): armed again, so the watcher fires it on the next crossing.
 *  It sat "Triggered" until its deadline with a button that could only refuse. Never while a send is in flight. */
export function opRearm(orders: SnOrder[], id: string, now: number): SnOrder | null {
  const o = orders.find((x) => x.id === id);
  if (!o || o.status !== "triggered" || o.kind !== "limit" || now >= o.expiresAt || snSendLive(o, now)) return null;
  o.status = "armed"; o.updatedAt = now; delete o.triggeredAt; delete o.reason; delete o.sending;
  o.sendNote = "The price left the limit before it was sent: watching again.";
  return o;
}
/** Does this fire-time refusal close the order? Only when there is nothing to trade. A short gas balance keeps it
 *  open (top up, then send): a stop-loss closed as Failed for 0.2 STRK of gas protected nothing. */
export const snFailCloses = (reason: string | undefined): boolean => /nothing left/i.test(String(reason ?? ""));

// ── quick TP / SL presets (two taps from the position) ───────────────────────────────────────────────────────
export const SN_TP_PRESETS = [25, 50, 100] as const;
export const SN_SL_PRESETS = [10, 20, 30] as const;
/** The trigger price of a preset: +pct% over the price now for a take-profit, -pct% under it for a stop-loss. */
export function snPresetPrice(role: SnRole, pct: number, nowUsd: number): number {
  if (!(nowUsd > 0) || !(pct > 0)) return 0;
  return role === "tp" ? nowUsd * (1 + pct / 100) : pct < 100 ? nowUsd * (1 - pct / 100) : 0;
}
/** The share a new leg takes by default: all the side has left, or `want` when that is less. 0 = the side is full. */
export function snPresetShare(left: number, want = 100): number {
  const v = Math.min(left, want);
  return v >= 1 ? Math.round(v * 100) / 100 : 0;
}

// ── a form's level sizes always fit the share still free (owner 2026-12-14: "Take-profit sizes add up to 151%") ──
// The form checked its own levels only: 100% in the form on top of an open 51% take-profit reached the server as 151%
// and was refused, a dead end. The page now fits the sizes itself; the server check stays as the last line of defence.
const whole = (p: unknown) => Math.max(1, Math.min(100, Math.round(Number(p) || 0)));
/** The levels' sizes fitted into `free`% (whole %, each at least 1): unchanged when they fit, else scaled down in
 *  proportion to exactly the free share. `fits` false = not even 1% per level is free (the caller offers Replace). */
export function snFitShares(pcts: readonly number[], free: number): { pcts: number[]; scaled: boolean; fits: boolean } {
  const want = pcts.map(whole);
  const sum = want.reduce((s, p) => s + p, 0);
  if (sum <= free + 1e-9) return { pcts: want, scaled: false, fits: true };
  const cap = Math.floor(Math.max(0, free) + 1e-9);
  if (cap < want.length) return { pcts: want, scaled: false, fits: false };
  const out = want.map((p) => Math.max(1, Math.floor((p * cap) / sum)));
  let rest = cap - out.reduce((s, p) => s + p, 0);
  for (let guard = 0; rest !== 0 && guard < 400; guard++) {
    // hand out (or take back) 1% at a time: to the level furthest under its exact share, from the largest level
    let k = 0;
    for (let i = 1; i < out.length; i++) {
      if (rest > 0 ? (want[i] * cap) / sum - out[i] > (want[k] * cap) / sum - out[k] : out[i] > out[k]) k = i;
    }
    if (rest < 0 && out[k] <= 1) break;
    out[k] += rest > 0 ? 1 : -1; rest += rest > 0 ? -1 : 1;
  }
  return { pcts: out, scaled: true, fits: true };
}
/** Level `i` set to `p`%: it keeps what was asked (as far as the free share goes), the other levels give way. */
export function snSetShare(pcts: readonly number[], i: number, p: number, free: number): number[] {
  const cap = Math.floor(Math.max(0, free) + 1e-9), n = pcts.length;
  if (i < 0 || i >= n) return pcts.map(whole);
  const mine = Math.max(1, Math.min(whole(p), cap - (n - 1)));
  const others = snFitShares(pcts.filter((_, j) => j !== i), Math.max(0, cap - mine)).pcts;
  return [...others.slice(0, i), mine, ...others.slice(i)];
}
/** One more level: it takes the share nothing uses yet; with none left, the free share is split evenly. */
export function snAddShare(pcts: readonly number[], free: number): number[] {
  const cur = pcts.map(whole), cap = Math.floor(Math.max(0, free) + 1e-9), n = cur.length + 1;
  const spare = cap - cur.reduce((s, p) => s + p, 0);
  if (spare >= 1) return [...cur, spare];
  if (cap < n) return [...cur, 1];
  const each = Math.floor(cap / n);
  return [...cur.map(() => each), cap - each * (n - 1)];
}
/** The share one side would have free if its still-armed orders were replaced (sold or in-flight legs stay counted). */
export function snShareLeftIfReplaced(orders: readonly SnOrder[], token: string, role: SnRole): number {
  const g = snJoinGroup(orders, token);
  const armed = g ? orders.filter((o) => o.groupId === g && o.role === role && o.status === "armed").reduce((s, o) => s + (Number(o.sizePct) || 0), 0) : 0;
  return Math.min(100, Math.round((snShareLeft(orders, token, role) + armed) * 100) / 100);
}
