// Layerswap's keyless API shares one small budget across every caller (2026-12-11: STARKPad's server was answered 429
// mid-bridge). Pure pieces the bridge server builds on (lib/server/starknet/bridge.ts), unit-tested in
// scripts/starknet-bridge-budget.test.mjs:
//   - SwrCache: a bounded cache that serves a fresh value, serves a stale one while ONE background refresh runs, and
//     joins concurrent loads of the same key (ten tabs opening the bridge cost one listing call, not ten);
//   - Budget: a token bucket for the whole server plus a cooldown after a confirmed 429. Listings and quotes are
//     "spendable" (served stale or refused fast when the bucket is empty); a transfer's creation and its status are
//     "priority" and always go through, so a user mid-transfer is never the one cut off.
// No I/O here; the clock is injectable.

export type Now = () => number;

/** Marks a value as a fallback answer (SwrCache `degraded`): objects only. */
const DEGRADED = new WeakSet<object>();
export const markDegraded = <T extends object>(v: T): T => { DEGRADED.add(v); return v; };
export const isDegraded = (v: unknown): boolean => typeof v === "object" && v !== null && DEGRADED.has(v);

interface Entry<T> { v: T; at: number }

/** Stale-while-revalidate cache with in-flight join and a hard size bound (oldest entry out first). */
export class SwrCache<T> {
  private map = new Map<string, Entry<T>>();
  private flying = new Map<string, Promise<T>>();
  /** `degraded(v)`: an answer built without its source (a fallback): kept, but refreshed again after `retryMs`
   *  (default 60 s) instead of a whole ttl. */
  private o: { ttlMs: number; staleMs: number; max: number; now?: Now; degraded?: (v: T) => boolean; retryMs?: number };
  constructor(o: { ttlMs: number; staleMs: number; max: number; now?: Now; degraded?: (v: T) => boolean; retryMs?: number }) { this.o = o; }
  private now() { return (this.o.now ?? Date.now)(); }
  get size() { return this.map.size; }
  /** The value without loading (fresh or stale), or undefined. */
  peek(key: string): T | undefined {
    const e = this.map.get(key);
    return e && this.now() - e.at < this.o.staleMs ? e.v : undefined;
  }
  set(key: string, v: T, at = this.now()) {
    this.map.delete(key);
    this.map.set(key, { v, at });
    while (this.map.size > this.o.max) this.map.delete(this.map.keys().next().value as string);
  }
  delete(key: string) { this.map.delete(key); }
  /** One load per key at a time: every caller that arrives while it runs gets the same promise. */
  private load(key: string, loader: () => Promise<T>): Promise<T> {
    const f = this.flying.get(key);
    if (f) return f;
    const p = loader().then((v) => {
      const short = this.o.degraded?.(v) === true;
      this.set(key, v, short ? this.now() - Math.max(0, this.o.ttlMs - (this.o.retryMs ?? 60_000)) : this.now());
      return v;
    }).finally(() => this.flying.delete(key));
    this.flying.set(key, p);
    return p;
  }
  /**
   * Fresh: returned as is. Stale (older than ttl, younger than stale): returned at once and refreshed in the
   * background (a failed refresh keeps the stale value). Missing or too old: loaded (joined); when that load fails
   * and a value older than `staleMs` is still held, it is returned rather than an error.
   */
  async get(key: string, loader: () => Promise<T>): Promise<T> {
    const e = this.map.get(key);
    const age = e ? this.now() - e.at : Infinity;
    if (e && age < this.o.ttlMs) return e.v;
    if (e && age < this.o.staleMs) {
      this.load(key, loader).catch(() => {});
      return e.v;
    }
    try {
      return await this.load(key, loader);
    } catch (err) {
      if (e) return e.v;
      throw err;
    }
  }
  /** In-flight loads (tests). */
  get inFlight() { return this.flying.size; }
}

/** A bounded map of promises: the same key while one is pending or fresh returns it (quotes, status reads). */
export class Joiner<T> {
  private map = new Map<string, { at: number; p: Promise<T> }>();
  private o: { ttlMs: number; max: number; now?: Now };
  constructor(o: { ttlMs: number; max: number; now?: Now }) { this.o = o; }
  private now() { return (this.o.now ?? Date.now)(); }
  get size() { return this.map.size; }
  run(key: string, make: () => Promise<T>): Promise<T> {
    const hit = this.map.get(key);
    if (hit && this.now() - hit.at < this.o.ttlMs) return hit.p;
    const p = make();
    this.map.delete(key);
    this.map.set(key, { at: this.now(), p });
    while (this.map.size > this.o.max) this.map.delete(this.map.keys().next().value as string);
    // errors are never kept: the next caller asks again
    p.catch(() => { if (this.map.get(key)?.p === p) this.map.delete(key); });
    return p;
  }
}

export type Lane = "spendable" | "priority";

/**
 * The server's Layerswap budget: `perMin` requests a minute (token bucket, refilled continuously) and a cooldown
 * after Layerswap itself answered 429 twice. `take("spendable")` is false when the bucket is empty or a cooldown runs;
 * `take("priority")` always succeeds (it still uses a token when there is one).
 */
export class Budget {
  private tokens: number;
  private last: number;
  private coolUntil = 0;
  private o: { perMin: number; now?: Now };
  constructor(o: { perMin: number; now?: Now }) {
    this.o = o;
    this.tokens = o.perMin;
    this.last = this.now();
  }
  private now() { return (this.o.now ?? Date.now)(); }
  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.o.perMin, this.tokens + ((t - this.last) * this.o.perMin) / 60_000);
    this.last = t;
  }
  take(lane: Lane): boolean {
    this.refill();
    if (lane === "priority") {
      if (this.tokens >= 1) this.tokens -= 1;
      return true;
    }
    if (this.now() < this.coolUntil || this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  /** Layerswap said 429: no spendable call for `ms` (its Retry-After, 15 s to 2 min), and the bucket is emptied. */
  cool(ms: number) {
    const d = Math.min(120_000, Math.max(15_000, Number.isFinite(ms) ? ms : 30_000));
    this.coolUntil = Math.max(this.coolUntil, this.now() + d);
    this.tokens = 0;
  }
  /** ms left in a cooldown (0 = none). */
  cooling(): number { return Math.max(0, this.coolUntil - this.now()); }
  get left(): number { this.refill(); return Math.floor(this.tokens); }
}

/** Requests a minute the server may spend on Layerswap: 120 keyless (its shared budget), 600 with a partner key.
 *  LAYERSWAP_BUDGET_PER_MIN (10-2000) overrides. */
export function budgetPerMin(hasKey: boolean, raw?: string): number {
  const n = Number(String(raw ?? "").trim());
  if (/^\d{2,4}$/.test(String(raw ?? "").trim()) && n >= 10 && n <= 2000) return n;
  return hasKey ? 600 : 120;
}

/** Which Layerswap call is priority: a transfer's creation and its status (a user mid-transfer is never cut off). */
export function laneOf(path: string, method = "GET"): Lane {
  if (method.toUpperCase() === "POST" && /^\/swaps(\?|$)/.test(path)) return "priority";
  if (/^\/swaps\/[0-9a-fA-F-]{36}(\?|$)/.test(path)) return "priority";
  return "spendable";
}

/** A pair's limits learned from Layerswap's own LESS_THAN_MIN / GREATER_THAN_MAX answers, in the source token. */
export interface PairLimit { min?: number; max?: number }
/** "too small" / "too large" for an amount against a learned limit, or null when it fits or nothing is known. */
export function limitVerdict(amount: number, l: PairLimit | undefined): { code: "LESS_THAN_MIN_ERROR" | "GREATER_THAN_MAX_ERROR"; limit: number } | null {
  if (!l || !(amount > 0)) return null;
  if (l.min !== undefined && l.min > 0 && amount < l.min) return { code: "LESS_THAN_MIN_ERROR", limit: l.min };
  if (l.max !== undefined && l.max > 0 && amount > l.max) return { code: "GREATER_THAN_MAX_ERROR", limit: l.max };
  return null;
}
