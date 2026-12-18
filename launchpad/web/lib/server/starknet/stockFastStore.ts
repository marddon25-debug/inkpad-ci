import "server-only";
// STARKPad stocks fast lane (design S v2): the rows the quote API, the solver worker and the watchdog share, behind one
// small store interface (live: the app's KV with its compare-and-set; tests and the simulator: one in-memory store
// shared by several "processes"). Nothing here holds a key or a signature.
//   snf:quote:<id>   the quote record (HMAC'd, "used" set once with compare-and-set)
//   snf:job:<id>     one order's journal row (the fast copy; the durable copy is the worker's JSON-lines file)
//   snf:active       ids of orders that are not finished
//   snf:beat         the solver's heartbeat (float, gas, what is in flight)      snf:watch  the fast watchdog's row
//   snf:kill         the kill switch: SET by the solver, the watchdog or the owner; CLEARED by the owner only
//   snf:caps         rolling notional and fill counts      snf:rl:<addr>  one address's quote limits
//   snf:iq:*         instant mode: signed quotes, their counters and the room live quotes hold (stockFastInstantQuote.ts)
//   snf:inv:*        the inventory solver: restock jobs, swap-event cursor, inventory expectation (stockFastInventory.ts)
import { kvMutate, kvRead, kvSave } from "../kv";

export interface FastStore {
  /** `read` false = the store didn't answer (callers fail closed). */
  get<T>(key: string): Promise<{ v: T | null; read: boolean }>;
  set<T>(key: string, v: T, ttlSec?: number): Promise<void>;
  /** Atomic read-modify-write; `apply` may run more than once. Throws when the store can't say. */
  mutate<T, R>(key: string, empty: () => T, apply: (cur: T) => { next?: T; result: R }): Promise<R>;
}
export const kvFastStore: FastStore = {
  get: <T>(key: string) => kvRead<T | null>(key, null),
  set: (key, v, ttlSec) => kvSave(key, v, ttlSec),
  mutate: (key, empty, apply) => kvMutate(key, empty, apply),
};
/** An in-memory store (tests and the simulator; never used by the app). `fail` makes every call throw / go unread. */
/** Re-audit rule (build notes 9.8, 9.10): the band key and the quote key never live in the same process or host
 *  config. A process that holds (or is given the role of) both refuses both: no quote is signed and no band is set.
 *  Returns the reason, or null. "No band key" mode = no STOCK_FAST_BAND_* at all: the cold address sets bands by hand
 *  and the server only reads them. */
export function keyConflict(env: NodeJS.ProcessEnv = process.env): string | null {
  const roles = (env.STOCK_FAST_ROLE || "").split(",").map((x) => x.trim());
  const quote = roles.includes("quoter") || !!(env.STOCK_FAST_QUOTE_KEY || "").trim();
  const band = roles.includes("band") || !!(env.STOCK_FAST_BAND_KEY || "").trim() || !!(env.STOCK_FAST_BAND_ACCOUNT || "").trim();
  return quote && band ? "The quote key and the band key must never be in the same process: run the band job as its own process without STOCK_FAST_QUOTE_KEY, and the quoter without STOCK_FAST_BAND_*." : null;
}

/** The epoch fence: the highest quote_epoch seen for an escrow (from instant_config reads and QuotesVoided events).
 *  Monotonic. Returns the fence after noting `epoch`, or null when the store can't be written (then: no quote). A
 *  read below the fence is a lagging node: the server must not sign with it (every set_quote_key and void_quotes
 *  bumps the epoch, so a stale epoch is a quote that reverts 'quote voided'). */
export async function noteEpoch(store: FastStore, escrow: string, epoch: bigint): Promise<bigint | null> {
  try {
    return await store.mutate<string, bigint>(K.iepoch(escrow), () => "0", (cur) => {
      const c = BigInt(cur || "0");
      return epoch > c ? { next: String(epoch), result: epoch } : { result: c };
    });
  } catch { return null; }
}

export function memoryFastStore(): FastStore & { rows: Map<string, string>; fail: boolean } {
  const rows = new Map<string, string>();
  const s = {
    rows, fail: false,
    async get<T>(key: string) { if (s.fail) return { v: null, read: false }; const r = rows.get(key); return { v: r === undefined ? null : (JSON.parse(r) as T), read: true }; },
    async set<T>(key: string, v: T) { if (s.fail) throw new Error("store down"); rows.set(key, JSON.stringify(v)); },
    async mutate<T, R>(key: string, empty: () => T, apply: (cur: T) => { next?: T; result: R }) {
      if (s.fail) throw new Error("store down");
      const r = rows.get(key), m = apply(r === undefined ? empty() : (JSON.parse(r) as T));
      if (m.next !== undefined) rows.set(key, JSON.stringify(m.next));
      return m.result;
    },
  };
  return s;
}

export const K = {
  quote: (id: string) => `snf:quote:${BigInt(id).toString(16)}`, job: (id: string) => `snf:job:${BigInt(id).toString(16)}`,
  hint: (id: string) => `snf:hint:${BigInt(id).toString(16)}`, user: (a: string) => `snf:user:${BigInt(a).toString(16)}`, rl: (a: string) => `snf:rl:${BigInt(a).toString(16)}`,
  active: "snf:active", beat: "snf:beat", watch: "snf:watch", kill: "snf:kill", caps: "snf:caps", declines: "snf:declines", ledger: "snf:ledger", reverts: "snf:reverts", cursor: "snf:cursor",
  // instant mode: one signed quote, one account's quote counters, the counters of all accounts, the room live quotes hold,
  // the inventory solver's restock jobs, its swap-event cursor and its inventory expectation
  iquote: (id: string) => `snf:iq:${BigInt(id).toString(16)}`, iepoch: (escrow: string) => `snf:iep:${BigInt(escrow).toString(16)}`, irl: (a: string) => `snf:iqrl:${BigInt(a).toString(16)}`,
  iglobal: "snf:iq:global", ires: "snf:iq:res", restock: "snf:inv:jobs", swapCursor: "snf:inv:cursor", invExpected: "snf:inv:expected", gasSamples: "snf:gas:samples",
};

/** What the solver publishes every pass. Amounts are decimal strings of raw units; null = unread. */
export interface FastBeat {
  at: number; by: string; leader: boolean; killed: string | null;
  snUsdc6: string | null; rhUsdg6: string | null; strkRaw: string | null; ethWei: string | null;
  buysOff: boolean; sellsOff: boolean;
  buysInFlight: number; buysByTicker: Record<string, number>; sellsUnreleased: number; sellsByTicker: Record<string, number>;
  /** gas burn per hour from the solver's own readings (raw, 18 dp) and refills in the last 24 h; absent = not measured yet */
  strkBurnHour?: string; ethBurnHour?: string; strkRefills?: number; ethRefills?: number;
}
/** What the fast watchdog publishes every cycle (spec §8.2 W15: older than 60 s = no fast quotes). */
export interface FastWatchRow { at: number; fastOff: string | null; buysOff: boolean; sellsOff: boolean; tickersOff: string[]; alarms: number }
export interface KillRow { reason: string; at: number; by: string }

export const readKill = (s: FastStore) => s.get<KillRow>(K.kill);
/** Set the kill switch (never overwrites an earlier reason: the first cause is the one the owner needs). */
export const setKill = (s: FastStore, reason: string, by: string, now = Date.now()) =>
  s.mutate<KillRow | null, void>(K.kill, () => null, (cur) => (cur ? { result: undefined } : { next: { reason: reason.slice(0, 200), at: now, by }, result: undefined }));
/** OWNER ONLY (the worker script's --resume): the solver and the watchdog never call this (spec §5.6, U20). */
export const clearKillByOwner = (s: FastStore) => s.set<KillRow | null>(K.kill, null);

// ───────────────────────────── rolling caps (spec §5.2) ─────────────────────────────

export interface CapRow { at: number; side: "buy" | "sell"; usd6: string; id: string }
const HOUR = 3_600_000, DAY = 86_400_000;
export interface CapLimits { hourlyCap6: bigint; dailyCap6: bigint; fillsPerHour: number; fillsPerDay: number }
/** Would one more order of `usd6` on `side` stay inside the hourly and daily dollar caps and the fill counts? */
export function capsAllow(rows: readonly CapRow[], side: "buy" | "sell", usd6: bigint, now: number, lim: CapLimits): boolean {
  const mine = rows.filter((r) => r.side === side && now - r.at < DAY);
  const hour = mine.filter((r) => now - r.at < HOUR);
  const sum = (x: readonly CapRow[]) => x.reduce((a, r) => a + BigInt(r.usd6), 0n);
  return sum(hour) + usd6 <= lim.hourlyCap6 && sum(mine) + usd6 <= lim.dailyCap6 && hour.length + 1 <= lim.fillsPerHour && mine.length + 1 <= lim.fillsPerDay;
}
/** Reserve cap room for an order atomically (once per order id). false = over a cap. */
export const capsReserve = (s: FastStore, row: CapRow, lim: CapLimits) =>
  s.mutate<CapRow[], boolean>(K.caps, () => [], (cur) => {
    const live = cur.filter((r) => row.at - r.at < DAY);
    if (live.some((r) => r.id === row.id)) return { result: true };
    return capsAllow(live, row.side, BigInt(row.usd6), row.at, lim) ? { next: [...live, row], result: true } : { result: false };
  });
/** Give the room back (an order that was accepted and then sent nothing). */
export const capsRelease = (s: FastStore, id: string) =>
  s.mutate<CapRow[], void>(K.caps, () => [], (cur) => (cur.some((r) => r.id === id) ? { next: cur.filter((r) => r.id !== id), result: undefined } : { result: undefined }));

/** Count one event in a rolling hour under `max`; false = the cap is reached (nothing recorded). */
export const hourlyTake = (s: FastStore, key: string, max: number, now: number) =>
  s.mutate<number[], boolean>(key, () => [], (cur) => {
    const live = cur.filter((t) => now - t < HOUR);
    return live.length >= max ? { result: false } : { next: [...live, now], result: true };
  });
