import "server-only";
// STARKNET REFERRALS: the ledger (rules in lib/starknet/referral.ts). Value is only ever read from the chain: a trade's
// credit is 20% of what its own receipt shows going to the platform, in a STARKPad quote token, from a transaction the
// bound trader sent; a payout is marked paid only from the owner's own payout transaction's receipt. Arc's referral
// ledger (lib/server/referrals.ts) is untouched.
import { hash } from "starknet";
import { randomUUID } from "node:crypto";
import { kvClaim, kvClaimOwner, kvMutate, kvRead, kvUnclaim } from "../kv";
import { snRpc } from "./rpc";
import { feeConfig } from "./fees";
import { verifyStarknetTyped } from "../communityVerify";
import { verifySignature } from "../verify";
import { LAUNCH_QUOTES } from "@/lib/starknet/constants";
import { V2 } from "@/lib/starknet/v2";
import { snFelt } from "@/lib/starknet/comments";
import { quoteUsd } from "./prices";
import { RACE_KEEP_WEEKS, raceCodeLabel, raceWeek, raceWeekEnd, raceWeekStart, rankRace, type RaceRow } from "@/lib/starknet/referralRace";
import { isEvmRef, referralShare, refKey, snPayoutMessage, snReferralBindTypedData, SN_PAYOUT_SKEW_MS, SN_PAYOUT_TITLE_LEGACY, SN_REFERRALS_DOMAIN_LEGACY } from "@/lib/starknet/referral";

interface Book { owed: Record<string, string>; paid: Record<string, string>; trades: number; referred: number }
interface State {
  payout: Record<string, { to: string; at: number }>; // EVM referrer → its Starknet payout account
  bind: Record<string, string>; // Starknet trader → referrer key
  books: Record<string, Book>; // referrer key → earnings (raw, per quote-token address)
  seen: string[]; // credited / paid tx hashes (most recent 20k)
  /** THE WEEKLY RACE (lib/starknet/referralRace.ts): week → referrer key → what its friends' trades earned it that
   *  week (raw, per quote token), how many trades, and which referred wallets traded. Absent on older ledgers. */
  weeks?: Record<string, Record<string, WeekBook>>;
}
interface WeekBook { amt: Record<string, string>; trades: number; traders: string[]; joined?: string[] }
const KEY = "starknet:referrals:v1";
const empty = (): State => ({ payout: {}, bind: {}, books: {}, seen: [] });
const SEEN_MAX = 20_000;
const TRANSFER = hash.getSelectorFromName("Transfer");
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const book = (s: State, r: string): Book => (s.books[r] ??= { owed: {}, paid: {}, trades: 0, referred: 0 });
const add = (m: Record<string, string>, k: string, v: bigint) => { m[k] = (BigInt(m[k] ?? "0") + v).toString(); };
const quoteOf = (token: string) => LAUNCH_QUOTES.find((q) => BigInt(q.address) === BigInt(token));
// PERMANENT per-transaction marks (audit 2026-12-07 MED-2): `seen` keeps only the last 20k hashes, so an old credited
// trade (or an owner payout) could be recorded again once newer ones pushed it out. One claim per hash, never expiring,
// taken just before the ledger write (a failed write gives it back). `seen` stays as the record of older entries.
export const creditMark = (tx: string) => `starknet:referrals:credited:${tx}`;
export const paidMark = (tx: string) => `starknet:referrals:paid:${tx}`;
async function onceForTx<T>(mark: string, dup: T, write: () => Promise<T>): Promise<T> {
  const id = randomUUID();
  if (!(await kvClaim(mark, id))) return dup;
  try {
    return await write();
  } catch (e) {
    await kvUnclaim(mark, id).catch(() => {});
    throw e;
  }
}

/** The referrer's race book for the week `now` falls in (made if absent); drops weeks past the keep window. */
function weekBook(s: State, ref: string, now: number): WeekBook {
  const wk = raceWeek(now);
  const weeks = (s.weeks ??= {});
  for (const k of Object.keys(weeks)) if (Number(k) <= wk - RACE_KEEP_WEEKS) delete weeks[k];
  return ((weeks[wk] ??= {})[ref] ??= { amt: {}, trades: 0, traders: [] });
}
/** Adds one trade's referral share to the referrer's race book for the week it is recorded in. */
function weekAdd(s: State, ref: string, trader: string, credit: Record<string, bigint>, now = Date.now()) {
  const b = weekBook(s, ref, now);
  for (const [k, v] of Object.entries(credit)) add(b.amt, k, v);
  b.trades++;
  if (!b.traders.includes(trader)) b.traders.push(trader);
}
/** One wallet joined through the referrer's link this week (a wallet binds once, ever, so it counts once, ever). */
function weekJoin(s: State, ref: string, trader: string, now = Date.now()) {
  const b = weekBook(s, ref, now);
  if (!(b.joined ??= []).includes(trader)) b.joined.push(trader);
}
export const raceMark = (tx: string) => `starknet:referrals:race:${tx}`;

/** The account a referrer is paid at on Starknet, or "" (an EVM referrer that hasn't linked one). */
const payoutIn = (s: State, ref: string): string => (isEvmRef(ref) ? s.payout[ref]?.to ?? "" : ref);

/** ERC-20 Transfer events of a receipt as {token, from, to, amount} (both the keyed and the data-only layouts). */
function transfers(events: { from_address: string; keys: string[]; data: string[] }[]) {
  const out: { token: string; from: string; to: string; amount: bigint }[] = [];
  for (const e of events ?? []) {
    if (!e.keys?.length || BigInt(e.keys[0]) !== BigInt(TRANSFER)) continue;
    const [from, to, lo, hi] = e.keys.length >= 3 ? [e.keys[1], e.keys[2], e.data[0], e.data[1]] : [e.data[0], e.data[1], e.data[2], e.data[3]];
    if (from === undefined || to === undefined || lo === undefined) continue;
    out.push({ token: snFelt(e.from_address), from: snFelt(from), to: snFelt(to), amount: BigInt(lo) + (BigInt(hi ?? "0") << 128n) });
  }
  return out;
}

async function readTx(txHash: string): Promise<{ sender: string; ok: boolean; moves: ReturnType<typeof transfers> }> {
  const [tx, rc] = await Promise.all([
    snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash }),
    snRpc<{ execution_status?: string; finality_status?: string; events: { from_address: string; keys: string[]; data: string[] }[] }>("starknet_getTransactionReceipt", { transaction_hash: txHash }),
  ]);
  return { sender: snFelt(tx?.sender_address), ok: rc?.execution_status === "SUCCEEDED", moves: transfers(rc?.events ?? []) };
}

const platformAccounts = () => new Set([snFelt(V2.platformRecipient), snFelt(feeConfig().starknet)].filter(Boolean));

// ── referrer side ────────────────────────────────────────────────────────────────────────────────────────────────
/** An EVM referrer links (or changes) its Starknet payout account with one personal_sign. */
export async function setPayout(b: { referrer: unknown; payout: unknown; at: unknown; sig: unknown }): Promise<{ ok: true; to: string }> {
  const ref = refKey(b.referrer), to = snFelt(b.payout), at = Number(b.at);
  if (!isEvmRef(ref)) throw bad("a Starknet referral code is already paid at its own address");
  if (!to) throw bad("that isn't a Starknet address");
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > SN_PAYOUT_SKEW_MS) throw bad("your clock is out of sync - try again");
  // (the second check: a tab opened before the prompt was renamed still signs the old wording)
  if (!(await verifySignature(ref, snPayoutMessage(ref, to, at), b.sig, "arc-mainnet")) && !(await verifySignature(ref, snPayoutMessage(ref, to, at, SN_PAYOUT_TITLE_LEGACY), b.sig, "arc-mainnet"))) throw bad("only the referral code's own wallet can set its payout address", 403);
  await kvMutate<State, null>(KEY, empty, (s) => {
    if ((s.payout[ref]?.at ?? 0) >= at) return { result: null };
    s.payout[ref] = { to, at };
    return { next: s, result: null };
  });
  return { ok: true, to };
}

export interface ReferrerView { code: string; payout: string; trades: number; referred: number; owed: { token: string; symbol: string; decimals: number; raw: string }[]; paid: { token: string; symbol: string; decimals: number; raw: string }[] }
export async function referrerView(code: unknown): Promise<ReferrerView | null> {
  const ref = refKey(code);
  if (!ref) return null;
  const s = (await kvRead<State>(KEY, empty())).v;
  const b = s.books[ref];
  const rows = (m: Record<string, string> = {}) => Object.entries(m).filter(([, v]) => BigInt(v) > 0n).map(([t, raw]) => { const q = quoteOf(t); return { token: t, symbol: q?.symbol ?? "?", decimals: q?.decimals ?? 18, raw }; });
  return { code: ref, payout: payoutIn(s, ref), trades: b?.trades ?? 0, referred: b?.referred ?? 0, owed: rows(b?.owed), paid: rows(b?.paid) };
}

// ── trader side ──────────────────────────────────────────────────────────────────────────────────────────────────
/** Binds a Starknet trader to its first referrer (the trader's SNIP-12 signature is the whole authorization). */
export async function bindTrader(b: { trader: unknown; referrer: unknown; sig: unknown }): Promise<{ ok: boolean; referrer: string }> {
  const trader = snFelt(b.trader), ref = refKey(b.referrer);
  if (!trader || !ref || ref === trader) return { ok: false, referrer: "" };
  const cur = (await kvRead<State>(KEY, empty())).v.bind[trader];
  if (cur) return { ok: cur === ref, referrer: cur };
  let v = await verifyStarknetTyped(trader, snReferralBindTypedData(trader, ref), b.sig);
  if (v === false) v = await verifyStarknetTyped(trader, snReferralBindTypedData(trader, ref, SN_REFERRALS_DOMAIN_LEGACY), b.sig); // signed before the rename
  if (v === "unreachable") throw bad("Starknet didn't answer - try again", 503);
  if (!v) throw bad("signature did not verify", 401);
  return kvMutate<State, { ok: boolean; referrer: string }>(KEY, empty, (s) => {
    if (s.bind[trader]) return { result: { ok: s.bind[trader] === ref, referrer: s.bind[trader] } };
    s.bind[trader] = ref;
    book(s, ref).referred++;
    weekJoin(s, ref, trader);
    return { next: s, result: { ok: true, referrer: ref } };
  });
}

/** The account to pay a bound trader's referrer at (the bundle pays its 20% there in the same transaction), or "". */
export async function referrerPayoutOf(traderIn: unknown): Promise<{ referrer: string; payout: string }> {
  const trader = snFelt(traderIn);
  if (!trader) return { referrer: "", payout: "" };
  const s = (await kvRead<State>(KEY, empty())).v;
  const ref = s.bind[trader] ?? "";
  return { referrer: ref, payout: ref ? payoutIn(s, ref) : "" };
}

/** Credits a bound trader's referrer with 20% of the platform fee this trade's receipt shows. Idempotent per tx. */
export async function recordTrade(b: { trader: unknown; txHash: unknown }): Promise<{ ok: boolean; reason?: string; credited?: Record<string, string> }> {
  const trader = snFelt(b.trader), tx = snFelt(b.txHash);
  if (!trader || !tx) return { ok: false, reason: "bad input" };
  const s0 = (await kvRead<State>(KEY, empty())).v;
  const ref = s0.bind[trader];
  if (!ref) return { ok: false, reason: "no referrer" };
  if (!payoutIn(s0, ref)) return { ok: false, reason: "referrer has no Starknet payout address yet" };
  if (s0.seen.includes(tx) || (await kvClaimOwner(creditMark(tx)).catch(() => null))) return { ok: true, reason: "already counted" };
  const t = await readTx(tx);
  if (!t.ok) return { ok: false, reason: "not a successful transaction" };
  if (t.sender !== trader) return { ok: false, reason: "not this trader's transaction" };
  // a bundle pays the referrer its share inside the trade itself: never credit that transaction again
  const payTo = payoutIn(s0, ref);
  const plat = platformAccounts();
  if (t.moves.some((m) => m.to === payTo)) {
    // The race still counts it, once: what the bundle paid the referrer, never more than a quarter of the platform fee
    // the same receipt shows (the bundle splits a fee 80/20), so a plain transfer to the referrer counts for nothing.
    const platFee: Record<string, bigint> = {}, got: Record<string, bigint> = {};
    for (const m of t.moves) {
      if (!quoteOf(m.token)) continue;
      if (plat.has(m.to) && !plat.has(m.from)) platFee[m.token] = (platFee[m.token] ?? 0n) + m.amount;
      else if (m.to === payTo) got[m.token] = (got[m.token] ?? 0n) + m.amount;
    }
    const counted = Object.fromEntries(Object.entries(got).map(([k, v]) => { const cap = (platFee[k] ?? 0n) / 4n; return [k, v < cap ? v : cap] as [string, bigint]; }).filter(([, v]) => v > 0n));
    if (Object.keys(counted).length) await onceForTx(raceMark(tx), null, () => kvMutate<State, null>(KEY, empty, (s) => { weekAdd(s, ref, trader, counted); return { next: s, result: null }; })).catch(() => null);
    return { ok: true, reason: "referral already paid in this transaction" };
  }
  const fees: Record<string, bigint> = {};
  for (const m of t.moves) if (plat.has(m.to) && !plat.has(m.from) && quoteOf(m.token)) fees[m.token] = (fees[m.token] ?? 0n) + m.amount;
  const credit = Object.fromEntries(Object.entries(fees).map(([k, v]) => [k, referralShare(v)]).filter(([, v]) => (v as bigint) > 0n)) as Record<string, bigint>;
  if (!Object.keys(credit).length) return { ok: true, reason: "no platform fee in this transaction" };
  return onceForTx(creditMark(tx), { ok: true, reason: "already counted" }, () => kvMutate<State, { ok: boolean; reason?: string; credited?: Record<string, string> }>(KEY, empty, (s) => {
    if (s.seen.includes(tx)) return { result: { ok: true, reason: "already counted" } };
    const bk = book(s, ref);
    for (const [k, v] of Object.entries(credit)) add(bk.owed, k, v);
    bk.trades++;
    weekAdd(s, ref, trader, credit);
    s.seen.push(tx);
    if (s.seen.length > SEEN_MAX) s.seen.splice(0, s.seen.length - SEEN_MAX);
    return { next: s, result: { ok: true, credited: Object.fromEntries(Object.entries(credit).map(([k, v]) => [k, v.toString()])) } };
  }));
}

// ── the weekly race ──────────────────────────────────────────────────────────────────────────────────────────────
export interface RaceView { week: number; start: number; end: number; rows: (Omit<RaceRow, "code"> & { label: string })[]; me: Omit<RaceRow, "code"> | null; last: { label: string; points: number; prizeUsd: number }[]; unpriced: boolean }
async function weekEntries(wk: Record<string, WeekBook> | undefined) {
  const price = new Map<string, number>();
  let unpriced = false;
  const tokens = new Set(Object.values(wk ?? {}).flatMap((b) => Object.keys(b.amt)));
  await Promise.all([...tokens].map(async (t) => {
    const q = quoteOf(t);
    if (!q) return;
    try { price.set(t, (await quoteUsd(q.address, q.decimals)) / 10 ** q.decimals); } catch { unpriced = true; }
  }));
  const entries = Object.entries(wk ?? {}).map(([code, b]) => ({ code, joined: b.joined?.length ?? 0, usd: Object.entries(b.amt).reduce((a, [t, raw]) => a + Number(BigInt(raw)) * (price.get(t) ?? 0), 0) }));
  return { entries, unpriced };
}
/** This week's board (top 10, codes shortened), the asker's own standing, and last week's winners. Bonus dollars use
 *  the prices at the moment of asking; a token that can't be priced right now counts as 0 and sets `unpriced`. */
export async function raceView(codeIn?: unknown, now = Date.now()): Promise<RaceView> {
  const s = (await kvRead<State>(KEY, empty())).v;
  const week = raceWeek(now), me = codeIn ? refKey(codeIn) : "";
  const cur = await weekEntries(s.weeks?.[week]), prev = await weekEntries(s.weeks?.[week - 1]);
  const ranked = rankRace(cur.entries);
  const mineRow = me ? ranked.find((r) => r.code === me) : undefined;
  return {
    week, start: raceWeekStart(week), end: raceWeekEnd(week),
    rows: ranked.slice(0, 10).map(({ code, ...r }) => ({ ...r, label: raceCodeLabel(code) })),
    me: mineRow ? (({ code: _c, ...r }) => r)(mineRow) : null,
    last: rankRace(prev.entries).slice(0, 3).map((r) => ({ label: raceCodeLabel(r.code), points: r.points, prizeUsd: r.prizeUsd })),
    unpriced: cur.unpriced,
  };
}

// ── owner side ───────────────────────────────────────────────────────────────────────────────────────────────────
export interface OwedRow { code: string; payout: string; owed: { token: string; symbol: string; decimals: number; raw: string }[] }
/** Every referrer owed something with a payout address, and the transfers that pay them all (signed by the owner). */
export async function ownerOwed(): Promise<{ rows: OwedRow[]; calls: { contract_address: string; entry_point: string; calldata: string[] }[] }> {
  const s = (await kvRead<State>(KEY, empty())).v;
  // one row per payout ACCOUNT (an EVM code and a Starknet code may pay the same account)
  const byPayout = new Map<string, { codes: string[]; owed: Record<string, bigint> }>();
  for (const [code, b] of Object.entries(s.books)) {
    const payout = payoutIn(s, code);
    if (!payout) continue;
    for (const [t, v] of Object.entries(b.owed)) {
      if (BigInt(v) <= 0n) continue;
      const row = byPayout.get(payout) ?? { codes: [], owed: {} };
      if (!row.codes.includes(code)) row.codes.push(code);
      row.owed[t] = (row.owed[t] ?? 0n) + BigInt(v);
      byPayout.set(payout, row);
    }
  }
  const rows: OwedRow[] = [...byPayout].map(([payout, r]) => ({ code: r.codes.join(","), payout, owed: Object.entries(r.owed).map(([t, raw]) => { const q = quoteOf(t); return { token: t, symbol: q?.symbol ?? "?", decimals: q?.decimals ?? 18, raw: raw.toString() }; }) }));
  const u = (v: bigint) => ["0x" + (v & ((1n << 128n) - 1n)).toString(16), "0x" + (v >> 128n).toString(16)];
  const calls = rows.flatMap((r) => r.owed.map((o) => ({ contract_address: o.token, entry_point: "transfer", calldata: [r.payout, ...u(BigInt(o.raw))] })));
  return { rows, calls };
}

/** Marks owed amounts paid from the owner's payout transaction: what its receipt moved from the platform account to
 *  each referrer's payout account (never more than was owed). Idempotent per tx. */
export async function markPaidFromTx(txIn: unknown): Promise<{ ok: boolean; paid: number }> {
  const tx = snFelt(txIn);
  if (!tx) throw bad("bad transaction hash");
  const t = await readTx(tx);
  const plat = platformAccounts();
  if (!t.ok || !plat.has(t.sender)) throw bad("not a successful transaction from the platform account", 403);
  return onceForTx(paidMark(tx), { ok: true, paid: 0 }, () => kvMutate<State, { ok: boolean; paid: number }>(KEY, empty, (s) => {
    if (s.seen.includes(tx)) return { result: { ok: true, paid: 0 } };
    let paid = 0;
    const left = t.moves.filter((m) => plat.has(m.from)).map((m) => ({ ...m }));
    for (const [code, b] of Object.entries(s.books)) {
      const to = payoutIn(s, code);
      if (!to) continue;
      for (const m of left) {
        if (m.to !== to || m.amount <= 0n) continue;
        const owed = BigInt(b.owed[m.token] ?? "0");
        const take = owed < m.amount ? owed : m.amount;
        if (take <= 0n) continue;
        b.owed[m.token] = (owed - take).toString();
        add(b.paid, m.token, take);
        m.amount -= take;
        paid++;
      }
    }
    s.seen.push(tx);
    return { next: s, result: { ok: true, paid } };
  }));
}
