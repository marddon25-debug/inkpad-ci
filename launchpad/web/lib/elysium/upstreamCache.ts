// One upstream read per key per TTL, shared by every visitor (2026-11-08 elyspad-api outage: each viewer's poll went
// to the indexer on its own, and a few open tabs pushed its shared-CPU VM into Fly's CPU throttling). Concurrent asks
// for the same key wait on ONE fetch; a fresh answer is reused for `ttlMs`; when the upstream fails or stalls, the last
// good answer (up to `staleMs` old) is served instead of an error, so a page keeps its numbers through a hiccup.
// Only successful answers are stored. Bounded. Pure (no Next imports): tested in scripts/elysium-upstream-cache.test.mjs.
export type Cached = { status: number; body: string; at: number; stale?: boolean };
type Entry = { at: number; status: number; body: string };

export class UpstreamCache {
  private store = new Map<string, Entry>();
  private inflight = new Map<string, Promise<Cached>>();
  private max: number;
  constructor(max = 1000) { this.max = max; }

  // `swr`: a page's server seed (app/(site)/token/[address]/page.tsx) can't wait on the indexer. A good answer up to
  // staleMs old comes back at once, marked stale with its real `at` (the page shows it as such and revalidates), while
  // ONE refresh runs behind it. Visitors' polls never ask with swr, so a live number is never an old one.
  async get(key: string, ttlMs: number, staleMs: number, fetcher: () => Promise<{ status: number; body: string }>, now = Date.now, opts: { swr?: boolean } = {}): Promise<Cached> {
    const hit = this.store.get(key);
    if (hit && ttlMs > 0 && now() - hit.at < ttlMs) return { ...hit };
    if (opts.swr && hit && now() - hit.at < staleMs) {
      if (!this.inflight.has(key)) this.get(key, ttlMs, staleMs, fetcher, now).catch(() => {});
      return { ...hit, stale: true };
    }
    const running = this.inflight.get(key);
    if (running) return running;
    const job = (async (): Promise<Cached> => {
      try {
        const r = await fetcher();
        const at = now();
        if (r.status === 200 && ttlMs > 0) this.put(key, { at, status: r.status, body: r.body });
        // an upstream error with a recent good answer in hand: the good answer, marked stale
        if (r.status >= 500 && hit && at - hit.at < staleMs) return { ...hit, stale: true };
        return { ...r, at };
      } catch (e) {
        if (hit && now() - hit.at < staleMs) return { ...hit, stale: true };
        throw e;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, job);
    return job;
  }

  private put(key: string, e: Entry) {
    if (this.store.size >= this.max) {
      const oldest = this.store.keys().next().value; // insertion order: the oldest first
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.delete(key);
    this.store.set(key, e);
  }
}
