// Per-stage deadlines for a multi-part build (the STARKPad board): each part answers its fallback once `ms` passes
// (the read keeps running and fills its own caches), and the parts still pending are named, so a build that runs
// late says WHICH read stalled. 2026-12-07 outage: the board build never settled and nothing in the logs said where.

export type Stages = {
  /** `p` (its answer or its rejection), or `fallback` once `ms` passes first. */
  part<T>(name: string, p: Promise<T>, ms: number, fallback: T): Promise<T>;
  /** parts whose read has not settled yet (timed out or not) */
  pending(): string[];
  /** parts that answered with their fallback (time-out) */
  late(): string[];
};

export function stages(): Stages {
  const open = new Map<string, number>();
  const lateSet = new Set<string>();
  return {
    part(name, p, ms, fallback) {
      open.set(name, (open.get(name) ?? 0) + 1);
      const close = () => { const n = (open.get(name) ?? 1) - 1; if (n > 0) open.set(name, n); else open.delete(name); };
      let t: ReturnType<typeof setTimeout> | undefined;
      // ms is always finite here (setTimeout(Infinity) fires after 1 ms: TimeoutOverflowWarning)
      const wait = Number.isFinite(ms) && ms > 0 ? Math.min(ms, 2_147_483_647) : 0;
      const timer = new Promise<typeof fallback>((ok) => { t = setTimeout(() => { lateSet.add(name); ok(fallback); }, wait); });
      p.then(close, close); // pending = the READ itself, which a time-out does not end
      return Promise.race([p, timer]).finally(() => clearTimeout(t));
    },
    pending: () => [...open.keys()],
    late: () => [...lateSet],
  };
}
