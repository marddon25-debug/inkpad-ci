import "server-only";
// STARKPad v7 anti-snipe buy tax, read from the chain (StarkPadTokenV7: snipe_tax, snipe_whitelist, snipe_fee_wallet;
// the math is lib/starknet/snipeTax.ts). Reads only, never a transaction. INERT until v7 is live: a token is looked at
// only when its listing names the v7 locker (lib/starknet/v7.ts isV7Locker, false while V7 is off), so every v6 / v2
// launch and every other token answers null without a chain read.
// Caching: the schedule 5 s while its window is ahead or running, an hour once it is over or off (it never re-arms);
// the tax-free list and the fee wallet for good once read (fixed at deploy / at the launch).
import { EKUBO } from "../../starknet/constants";
import { V2 } from "../../starknet/v2";
import { V7, isV7Locker } from "../../starknet/v7";
import { snAddress } from "../../starknet/encode";
import { isTaxFree, snipeQuoteRate, type SnipeSchedule } from "../../starknet/snipeTax";
import { LruMap } from "../../lruMap";
import { getLaunch } from "./launches";
import { selector, snCall, StarknetRpcError } from "./rpc";
import type { SnEvent } from "./sim";

/** A v7 token's anti-snipe tax as the chain holds it. Times are unix seconds (0 = not started). `whitelist` /
 *  `feeWallet` null = not read (shown as "-", never as empty). `now` = the server's clock when answered. */
export interface SnipeState {
  token: string;
  bps: number;
  secs: number;
  opensAt: number;
  endsAt: number;
  whitelist: string[] | null;
  feeWallet: string | null;
  creator: string;
  locker: string;
  now: number;
}

const SCHEDULE_LIVE_MS = 5_000;
const SCHEDULE_FINAL_MS = 3_600_000;
const scheduleMemo = new LruMap<string, { at: number; final: boolean; v: { bps: number; secs: number; opensAt: number; endsAt: number } | null }>(2_000);
const listMemo = new LruMap<string, string[]>(2_000);
const feeMemo = new LruMap<string, string>(2_000);
const reading = new Map<string, Promise<SnipeState | null>>();

const nowSec = () => Math.floor(Date.now() / 1000);
/** `p`, or `onLate()` after `ms` (the late answer is dropped). */
function within<T>(p: Promise<T>, ms: number, onLate: () => T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((ok) => { t = setTimeout(() => ok(onLate()), ms); })]).finally(() => clearTimeout(t));
}
const LATE = Symbol("late");
const isFinal = (v: { bps: number; secs: number; opensAt: number; endsAt: number } | null, now: number) => !v || v.bps === 0 || v.secs === 0 || (v.opensAt > 0 && now >= v.endsAt);

/** The schedule, or null when the token has no tax (off, or a class without it). Throws when the chain can't be read. */
async function schedule(token: string): Promise<{ bps: number; secs: number; opensAt: number; endsAt: number } | null> {
  const hit = scheduleMemo.get(token);
  if (hit && Date.now() - hit.at < (hit.final ? SCHEDULE_FINAL_MS : SCHEDULE_LIVE_MS)) return hit.v;
  let v: { bps: number; secs: number; opensAt: number; endsAt: number } | null = null;
  try {
    const r = await within<string[] | typeof LATE>(snCall(token, "snipe_tax"), 3_000, () => LATE);
    if (r === LATE) throw new Error("the anti-snipe tax read timed out");
    v = { bps: Number(BigInt(r[0])), secs: Number(BigInt(r[1])), opensAt: Number(BigInt(r[2])), endsAt: Number(BigInt(r[3])) };
    if (v.bps === 0 || v.secs === 0) v = null;
  } catch (e) {
    // the contract answered (no such entry point / contract error: a v7 class without the tax): off. Anything else (no
    // node answered, a node's own limit) is not an answer: the last one, else the caller learns it is unknown.
    if (!(e instanceof StarknetRpcError && (e.code === 20 || e.code === 21 || e.code === 40))) {
      if (hit) return hit.v;
      throw e;
    }
    v = null;
  }
  scheduleMemo.set(token, { at: Date.now(), final: isFinal(v, nowSec()), v });
  return v;
}

async function whitelistOf(token: string): Promise<string[] | null> {
  const hit = listMemo.get(token);
  if (hit) return hit;
  try {
    const r = await snCall(token, "snipe_whitelist");
    const n = Number(BigInt(r[0]));
    if (!(n >= 0 && n <= 50) || r.length !== n + 1) return null;
    const list = r.slice(1).map((a) => snAddress(a)).filter(Boolean);
    listMemo.set(token, list);
    return list;
  } catch {
    return null;
  }
}

async function feeWalletOf(token: string, started: boolean): Promise<string | null> {
  const hit = feeMemo.get(token);
  if (hit !== undefined) return hit;
  try {
    const [w] = await snCall(token, "snipe_fee_wallet");
    const a = BigInt(w) === 0n ? "0x0" : snAddress(w);
    // set once by `start` (the launch): kept for good only after it
    if (started && a) feeMemo.set(token, a);
    return a || null;
  } catch {
    return null;
  }
}

/**
 * The anti-snipe state of a STARKPad v7 token, or null when it has none (not a v7 launch, v7 off, the tax off, or a
 * class without it). Shared by every caller for its cache life, one read at a time per token. Throws (503-able) only
 * when the token is a v7 launch and the chain could not be read.
 */
export async function snipeState(tokenIn: string): Promise<SnipeState | null> {
  const token = snAddress(tokenIn);
  if (!token || !V7) return null;
  // (the listing read, as the rest of the planner reads it: a store that didn't answer = not a known launch)
  const l = await within(getLaunch(token).catch(() => null), 2_000, () => null);
  if (!l || !isV7Locker(l.locker)) return null;
  // (the listing records the tax when on; a record without it is still read once: an hour's cache when off)
  let job = reading.get(token);
  if (!job) {
    job = (async () => {
      const s = await schedule(token);
      if (!s) return null;
      const [whitelist, feeWallet] = await Promise.all([l.snipe ? Promise.resolve(l.snipe.whitelist) : whitelistOf(token), feeWalletOf(token, s.opensAt > 0)]);
      return { token, ...s, whitelist, feeWallet, creator: l.creator, locker: snAddress(l.locker!), now: nowSec() };
    })().finally(() => reading.delete(token));
    reading.set(token, job);
  }
  const st = await job;
  return st ? { ...st, now: nowSec() } : null;
}

export type SnipeBuy = {
  /** The rate (bps) a buy quoted now must assume (lib/starknet/snipeTax.ts snipeQuoteRate); 0 = tax-free buyer. */
  rate: number;
  bps: number;
  secs: number;
  opensAt: number;
  endsAt: number;
  /** The buyer is on the tax-free list (or is the fee wallet / a venue). */
  taxFree: boolean;
  now: number;
} | { unknown: true };

/** What a buy of `token` landing at `taker` pays right now: null = no anti-snipe tax can apply (not a v7 token, off,
 *  or its window is over); `{ unknown }` = a v7 token whose tax couldn't be read (the planner must not guess 0). */
export async function snipeBuyTax(token: string, taker: string, nowMs = Date.now()): Promise<SnipeBuy | null> {
  let st: SnipeState | null;
  try {
    st = await snipeState(token);
  } catch {
    return { unknown: true };
  }
  if (!st) return null;
  const now = BigInt(Math.floor(nowMs / 1000));
  const sched: SnipeSchedule = { bps: st.bps, secs: st.secs, opensAt: BigInt(st.opensAt), endsAt: BigInt(st.endsAt) };
  const quoted = snipeQuoteRate(sched, now);
  const over = st.opensAt > 0 && Number(now) >= st.endsAt;
  if (over && quoted === 0) return null;
  // tax-free only when we know it (an unread list counts as "taxed": the conservative side); the creator's launch-second
  // exemption never applies to a quote
  const taxFree = isTaxFree(taker, {
    whitelist: st.whitelist ?? [], swapHops: [EKUBO.core, EKUBO.router, V2.avnuExchange], relays: [EKUBO.positions, V2.vault],
    core: EKUBO.core, locker: st.locker, token: st.token, creator: st.creator, feeWallet: st.feeWallet ?? "0x0", launchedAt: -1n,
  }, now);
  return { rate: taxFree ? 0 : quoted, bps: st.bps, secs: st.secs, opensAt: st.opensAt, endsAt: st.endsAt, taxFree, now: Number(now) };
}

const SNIPE_TAXED = BigInt(selector("SnipeTaxed"));
const TRANSFER = BigInt(selector("Transfer"));
/**
 * What a dry run shows the anti-snipe tax took from `buyer` on `token`: the SnipeTaxed events (keys [sel, buyer], data
 * gross u256, tax u256, bps, refund u256), else the burns buyer -> 0xdead. The buyer's token delta is then the NET and
 * delta + tax the gross the pool path paid. `bps` = the highest rate charged (0 = none seen).
 */
export function snipeTaxedIn(events: SnEvent[], token: string, buyer: string): { tax: bigint; bps: number } {
  let tax = 0n, bps = 0, seen = false;
  const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
  for (const e of events) {
    if (!same(e.from, token) || e.keys.length !== 2 || BigInt(e.keys[0]) !== SNIPE_TAXED || !same(e.keys[1], buyer) || e.data.length < 7) continue;
    seen = true;
    tax += BigInt(e.data[2]) + (BigInt(e.data[3]) << 128n);
    bps = Math.max(bps, Number(BigInt(e.data[4])));
  }
  if (seen) return { tax, bps };
  for (const e of events) {
    if (!same(e.from, token) || e.keys.length !== 3 || BigInt(e.keys[0]) !== TRANSFER || !same(e.keys[1], buyer) || !same(e.keys[2], "0xdead") || e.data.length !== 2) continue;
    tax += BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n);
  }
  return { tax, bps: 0 };
}
