// In-memory stand-in for lib/server/kv.ts (Upstash), shared by the order-watcher tests and the KV bench.
// One store = the shared database; each `machine()` is one Fly machine's view of it, with its own 3 s
// read cache (kvLoad / kvRead) and its own command counter. Costs are counted the way Upstash bills them:
//   kvMutate   1 GET, + 1 EVAL (the compare-and-set) when it writes
//   kvLoad     1 GET, or 0 inside the 3 s cache window
// Every await yields to the event loop, so two machines' compare-and-sets genuinely interleave.
const tick = () => new Promise((r) => setImmediate(r));

export function fakeStore({ now = () => Date.now(), ttl = 3_000 } = {}) {
  const data = new Map(); // key -> JSON
  const store = {
    data,
    get: (k) => (data.has(k) ? JSON.parse(data.get(k)) : undefined),
    set: (k, v) => { data.set(k, JSON.stringify(v)); },
    machine(name = "m") {
      const cache = new Map();
      const counts = { get: 0, eval: 0 };
      const view = {
        name, counts,
        /** async (key) => void, run after each mutate's read (to land another machine's write in between). */
        afterRead: null,
        commands: () => counts.get + counts.eval,
        reset: () => { counts.get = 0; counts.eval = 0; },
        async mutate(key, empty, apply) {
          for (let i = 0; i < 30; i++) {
            counts.get++;
            const raw = data.has(key) ? data.get(key) : null;
            await tick();
            if (view.afterRead) await view.afterRead(key);
            const cur = raw == null ? empty() : JSON.parse(raw);
            const { next, result } = apply(cur);
            if (next === undefined) return result;
            await tick();
            counts.eval++;
            if ((data.has(key) ? data.get(key) : null) !== raw) continue; // lost the race: replay on the winner's value
            data.set(key, JSON.stringify(next));
            cache.set(key, { at: now(), v: JSON.stringify(next) });
            return result;
          }
          throw Object.assign(new Error(`kv contention on ${key}`), { status: 503 });
        },
        async load(key, fallback) {
          const c = cache.get(key);
          if (c && now() - c.at < ttl) return JSON.parse(c.v);
          counts.get++;
          await tick();
          const raw = data.has(key) ? data.get(key) : JSON.stringify(fallback);
          cache.set(key, { at: now(), v: raw });
          return JSON.parse(raw);
        },
      };
      return view;
    },
  };
  return store;
}
