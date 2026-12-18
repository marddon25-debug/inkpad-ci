// The pump.fun tag's two reads, transport injected (lib/server/starknet/pumpAccounts.ts wires the Starknet nodes and
// fetch): an account's class hash (read once: a deployed class is kept for good, "not deployed" re-read after
// UNDEPLOYED_TTL_MS) and pump.fun's public profile (kept PROFILE_TTL_MS, misses too; one request per address at a time;
// a hard timeout; any failure answers "no profile" and is kept FAIL_TTL_MS, so a down API never slows the book or is
// asked again on every build). No chain call per render: the Holder book reads only what these caches lack.
// Imports only ./pumpFun: scripts/starknet-pump-holders.test.mjs.
import { PUMP_PROFILE_API, pad64, parsePumpProfile, type PumpProfile } from "./pumpFun";

export const PROFILE_TTL_MS = 3_600_000;
export const FAIL_TTL_MS = 300_000;
export const PROFILE_TIMEOUT_MS = 3_000;
export const UNDEPLOYED_TTL_MS = 6 * 3_600_000;

const canon = (a: string): string => { try { return "0x" + BigInt(a).toString(16); } catch { return String(a).toLowerCase(); } };

/** A bounded Map (oldest dropped first). */
class Bounded<K, V> extends Map<K, V> {
  private readonly max: number;
  constructor(max: number) { super(); this.max = max; }
  override set(k: K, v: V): this { if (super.has(k)) super.delete(k); super.set(k, v); while (super.size > this.max) super.delete(super.keys().next().value as K); return this; }
}

/** One JSON-RPC class-hash read per address: the hash, null for "not deployed" (error 20), undefined when unanswered. */
export type ClassReader = (addresses: string[]) => Promise<(string | null | undefined)[]>;

export function makeClassCache(read: ClassReader, o: { now?: () => number; max?: number; chunk?: number } = {}) {
  const now = o.now ?? Date.now;
  const known = new Bounded<string, { v: string | null; at: number }>(o.max ?? 50_000);
  const flight = new Map<string, Promise<void>>();
  const fresh = (k: string) => { const h = known.get(k); return !!h && (h.v !== null || now() - h.at < UNDEPLOYED_TTL_MS); };
  return {
    /** what is known now (undefined: not read yet) */
    get(a: string): string | null | undefined { return known.get(canon(a))?.v; },
    /** reads the addresses not known yet (each once at a time); never throws */
    async fill(addresses: readonly string[]): Promise<void> {
      const want = [...new Set(addresses.map(canon))].filter((k) => !fresh(k));
      const waits: Promise<void>[] = [];
      const todo = want.filter((k) => { const f = flight.get(k); if (f) { waits.push(f); return false; } return true; });
      const chunk = o.chunk ?? 100;
      for (let i = 0; i < todo.length; i += chunk) {
        const part = todo.slice(i, i + chunk);
        const p = read(part).then((r) => { part.forEach((k, j) => { if (r[j] !== undefined) known.set(k, { v: r[j] ? canon(r[j]!) : null, at: now() }); }); }).catch(() => {}).finally(() => { for (const k of part) flight.delete(k); });
        for (const k of part) flight.set(k, p);
        waits.push(p);
      }
      await Promise.all(waits);
    },
  };
}

export type Fetcher = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export function makeProfileCache(fetcher: Fetcher, o: { now?: () => number; timeoutMs?: number; concurrency?: number; max?: number } = {}) {
  const now = o.now ?? Date.now;
  const timeoutMs = o.timeoutMs ?? PROFILE_TIMEOUT_MS;
  const cache = new Bounded<string, { v: PumpProfile | null; at: number; ttl: number }>(o.max ?? 20_000);
  const flight = new Map<string, Promise<PumpProfile | null>>();
  let active = 0;
  const queue: (() => void)[] = [];
  const slot = async () => { if (active >= (o.concurrency ?? 4)) await new Promise<void>((r) => queue.push(r)); active++; };
  const release = () => { active--; queue.shift()?.(); };
  const one = async (k: string): Promise<PumpProfile | null> => {
    await slot();
    let v: PumpProfile | null = null, ttl = FAIL_TTL_MS;
    try {
      const r = await fetcher(PUMP_PROFILE_API + pad64(k), { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
      if (r.status === 404) ttl = PROFILE_TTL_MS; // "User not found": a real answer
      else if (r.ok) { v = parsePumpProfile(await r.json(), k); ttl = PROFILE_TTL_MS; }
    } catch { /* down, slow or refused: no profile for now */ } finally { release(); }
    cache.set(k, { v, at: now(), ttl });
    return v;
  };
  return {
    get(a: string): PumpProfile | null | undefined {
      const h = cache.get(canon(a));
      return h && now() - h.at < h.ttl ? h.v : h?.v ?? undefined;
    },
    /** fetches the profiles not cached (or stale), one request per address at a time, at most `limit` new requests;
     *  waits at most `waitMs`, never throws */
    async fill(addresses: readonly string[], waitMs = timeoutMs, limit = Infinity): Promise<void> {
      const jobs: Promise<unknown>[] = [];
      let started = 0;
      for (const a of new Set(addresses.map(canon))) {
        const h = cache.get(a);
        if (h && now() - h.at < h.ttl) continue;
        let f = flight.get(a);
        if (!f) { if (started++ >= limit) continue; f = one(a).finally(() => flight.delete(a)); flight.set(a, f); }
        jobs.push(f);
      }
      if (!jobs.length) return;
      await Promise.race([Promise.allSettled(jobs), new Promise((r) => setTimeout(r, waitMs))]);
    },
  };
}
