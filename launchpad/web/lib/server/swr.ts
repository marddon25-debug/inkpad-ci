import "server-only";
import { behind } from "./behind";
import { shared } from "../within";

// Stale-while-revalidate memo for slow server reads: a fresh answer comes from memory; a stale one is
// returned at once while ONE refresh runs in the background; only a cold key waits. Concurrent callers
// share the same in-flight read. Failures never replace a good answer.
type Entry = { at: number; v: unknown; bytes: number; until: number };
type Slot<T> = (Entry & { v: T }) | undefined;
const slots = new Map<string, Entry>();
const flights = new Map<string, Promise<unknown>>();
// 10k-visitor sizing (2026-10-29): per-user and per-token keys (me=, holder=, r=, per-address) churned past 2,000
// and pushed the hot shared entries out first. The map is kept in recency order (a hit or a refresh moves the key
// to the end), so the coldest key goes, and it holds more.
const MAX = 6_000;
// Audit 2026-12-07 HIGH-2: the count alone let 6,000 cache-busted copies of a 436 KB board sit in memory forever
// (~2.6 GB of a 4 GB heap). Now also bounded by BYTES (least recently used goes first) and by AGE (an entry past its
// staleMs is never served, so it is dropped instead of kept).
export const SWR_MAX_BYTES = 192 * 1024 * 1024;
const SWEEP_EVERY_MS = 30_000;
let total = 0;
let lastSweep = 0;

/** Size of a cached value: a string's length, a route snapshot's body; anything else a nominal 1 KB (its own
 *  callers bound those by count). */
export function swrWeight(v: unknown): number {
  if (typeof v === "string") return v.length;
  const body = (v as { body?: unknown } | null)?.body;
  if (typeof body === "string") return body.length + 512;
  return 1024;
}

const drop = (key: string) => { const e = slots.get(key); if (e) { total -= e.bytes; slots.delete(key); } };
const touch = (key: string, slot: Entry) => { drop(key); slots.set(key, slot); total += slot.bytes; };
function evict(now: number) {
  if (now - lastSweep > SWEEP_EVERY_MS) {
    lastSweep = now;
    for (const [k, e] of slots) if (e.until <= now && !flights.has(k)) drop(k);
  }
  while (slots.size > MAX || (total > SWR_MAX_BYTES && slots.size > 1)) drop(slots.keys().next().value!);
}

/** How long an answer with a part unread is kept: long enough for one crowd, short enough to heal by the next poll. */
export const WEAK_MS = 2_000;

/** `weak` says an answer has a part that did not read. It is kept for WEAK_MS and never served stale, and it does not take
 *  the place of a whole answer that may still be shown. */
export async function swr<T>(key: string, freshMs: number, staleMs: number, load: () => Promise<T>, weak?: (v: T) => boolean): Promise<T> {
  const now = Date.now();
  let s = slots.get(key) as Slot<T>;
  if (s && s.until <= now) { drop(key); s = undefined; }
  const age = s ? now - s.at : Infinity;
  const refresh = () => {
    let f = flights.get(key) as Promise<T> | undefined;
    if (!f) {
      f = shared(load().then((v) => {
        const at = Date.now();
        const thin = !!weak && weak(v);
        const had = slots.get(key) as Slot<T>;
        if (thin && had && had.until > at && !weak!(had.v)) return had.v;
        touch(key, { at, v, bytes: swrWeight(v), until: at + (thin ? WEAK_MS : Math.max(freshMs, staleMs)) });
        evict(at);
        return v;
      })).finally(() => flights.delete(key));
      flights.set(key, f);
    }
    return f;
  };
  if (s && age < freshMs) { touch(key, s); return s.v; }
  if (s && age < staleMs) { behind(refresh()); return s.v; }
  return refresh();
}

/** For tests: entries and bytes held. */
export const swrStats = () => ({ entries: slots.size, bytes: total });
