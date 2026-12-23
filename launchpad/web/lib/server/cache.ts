import "server-only";
import type { Address } from "viem";
import { after } from "next/server";
import { KV_ENABLED, kvLoad, kvSave } from "./kv";
import { isLeader } from "./leader";
import { behind } from "./behind";
import { shared } from "../within";

/**
 * Shared server-side primitives. These three were each hand-rolled in 3-7 modules with
 * identical semantics; a divergent copy is a bug waiting to happen (one place gets an
 * eviction fix, the others quietly keep leaking), so they live here once.
 */

/** Multicall3, at the same address on every chain we support. */
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;

/**
 * Bounded-concurrency map. A feed of N tokens must never fire 5N RPC calls at once - the
 * public endpoints throttle, and a throttled batch is slower than a serialised one.
 * Results keep input order regardless of completion order.
 */
export async function mapLimited<T, R>(xs: T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let i = 0;
  const worker = async () => {
    while (i < xs.length) {
      const k = i++;
      out[k] = await f(xs[k], k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker));
  return out;
}

/** How long an answer with a part unread is kept (see SwrOptions.weak). */
const WEAK_MS = 2_000;

export type SwrOptions = {
  /** Serve straight from cache below this age (ms). */
  fresh: number;
  /** Above `fresh` but below this, serve the stale value and refresh behind it (ms). */
  stale: number;
  /** Hard cap on entries; the OLDEST by write time are evicted first. */
  max?: number;
  /**
   * When a refresh past `stale` FAILS and an old value exists, serve the old value instead
   * of throwing. For a live ticker that is right: a stale buy list beats a 500. For a
   * price or a balance it is wrong, so this is off by default and opted into per cache.
   * A genuine cold miss still throws either way - there is nothing to serve.
   */
  serveStaleOnError?: boolean;
  /**
   * An answer with a part that did not read. It is kept for WEAK_MS only (then the next caller waits for a new one instead
   * of being handed the same gap), and it never takes the place of a whole answer still inside `stale`.
   */
  weak?: (data: unknown) => boolean;
  /**
   * Optional shared KV backing (Vercel KV). A serverless instance starts with an empty
   * in-memory map, so its first viewer pays the full cold compute; with KV set, a cold miss
   * seeds from the last instance's snapshot and serves it INSTANTLY while refreshing behind.
   * No-op when KV is unconfigured. `key` maps a cache key to a KV key (null = skip KV for it).
   */
  kv?: { key: (cacheKey: string) => string | null; maxAgeMs: number; writeEveryMs?: number; keep?: (data: unknown) => boolean };
};

export type SwrCache<A extends unknown[], R> = {
  /** Cached read: fresh hit, stale-while-revalidate, or a blocking cold compute. */
  (key: string, ...args: A): Promise<R>;
  /** Drop one key, or the whole cache when called with no argument. */
  invalidate(key?: string): void;
  /** Entry count. Tests and the ops page read this; nothing else should. */
  readonly size: number;
};

/**
 * Stale-while-revalidate + single-flight.
 *
 * Three distinct guarantees, all of which the hand-rolled copies got right and which any
 * replacement must keep:
 *  - **single-flight**: concurrent misses on one key share ONE computation.
 *  - **stale never rejects**: a failed background refresh is swallowed, because the caller
 *    already has a good value and must not be handed an error instead of it.
 *  - **oldest-first eviction**: by write time, not insertion order, so a recently-refreshed
 *    key is not evicted ahead of one that has sat untouched.
 *
 * A cold miss (or a value past `stale`) blocks and propagates failure, which is correct:
 * there is nothing to serve.
 */
export function swrCache<A extends unknown[], R>(
  compute: (key: string, ...args: A) => Promise<R>,
  { fresh, stale, max = 500, serveStaleOnError = false, kv, weak }: SwrOptions,
): SwrCache<A, R> {
  const cache = new Map<string, { at: number; data: R; thin?: boolean }>();
  const inflight = new Map<string, Promise<R>>();
  const lastKvWrite = new Map<string, number>();

  const writeKv = (key: string, data: R) => {
    // The shared copy only seeds a cold process (after a deploy); with two machines (2026-11-12) both wrote every key, so
    // only the leader writes it now (KV budget, 2026-12-05). The other machine still READS it on a cold start.
    if (!kv || !KV_ENABLED || !isLeader()) return;
    const kk = kv.key(key);
    if (!kk) return;
    // A weaker answer (a part unread) never replaces the shared copy.
    if (kv.keep && !kv.keep(data)) return;
    if (Date.now() - (lastKvWrite.get(key) ?? 0) < (kv.writeEveryMs ?? 60_000)) return;
    lastKvWrite.set(key, Date.now());
    void kvSave(kk, { at: Date.now(), data }).catch(() => {});
  };

  const read = async (key: string, ...args: A): Promise<R> => {
    const cached = cache.get(key);
    const held = cached ? Date.now() - cached.at : Infinity;
    const age = cached?.thin && held >= WEAK_MS ? Infinity : held;
    if (cached && age < fresh) return cached.data;

    const run = () => {
      let p = inflight.get(key);
      if (!p) {
        p = shared(compute(key, ...args)
          .then((data) => {
            const thin = !!weak && weak(data);
            const had = cache.get(key);
            if (thin && had && !had.thin && Date.now() - had.at < stale) return had.data;
            cache.set(key, { at: Date.now(), data, thin });
            if (cache.size > max) {
              const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at);
              for (let i = 0; i < oldest.length - max; i++) { cache.delete(oldest[i][0]); lastKvWrite.delete(oldest[i][0]); }
            }
            writeKv(key, data);
            return data;
          }))
          .finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      return p;
    };

    // Cold instance: seed from the shared KV snapshot and serve it instantly, refresh behind.
    if (!cached && kv && KV_ENABLED) {
      const kk = kv.key(key);
      if (kk) {
        // Bound the seed read so a slow (but not hard-down) KV can't dominate the cold path -
        // past the deadline, fall through to the live compute instead of waiting on the store.
        const snap = await Promise.race([
          kvLoad<{ at: number; data: R } | null>(kk, null).catch(() => null),
          new Promise<null>((r) => setTimeout(() => r(null), 800)),
        ]);
        if (snap && snap.data != null && Date.now() - snap.at < kv.maxAgeMs) {
          cache.set(key, { at: Date.now() - fresh, data: snap.data });
          const p = run().catch(() => {});
          try {
            after(() => p); // a serverless instance finishes the refresh after the response
          } catch {
            /* not in a request */
          }
          return snap.data;
        }
      }
    }

    if (cached && age < stale) {
      behind(run()); // see "stale never rejects" above
      return cached.data;
    }
    if (cached && serveStaleOnError) return run().catch(() => cached.data);
    return run();
  };

  return Object.defineProperties(read as SwrCache<A, R>, {
    invalidate: {
      value: (key?: string) => {
        if (key === undefined) cache.clear();
        else cache.delete(key);
      },
    },
    size: { get: () => cache.size },
  });
}
