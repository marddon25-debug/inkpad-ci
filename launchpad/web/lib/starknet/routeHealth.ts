// STARKPad swap route health (pure: no I/O, safe in the browser, where nothing is ever benched).
//
// The swap watchdog (lib/server/starknet/swapWatchdog.ts) probes every quote route once a minute and records each
// answer here. A route that fails BENCH_AFTER probes in a row is benched: routing skips it (the AVNU gate answers a
// local 429, the StarkPad Router is not planned, the Ekubo pool index is not asked) until one probe answers again.
// One state per process (globalThis), so every module reads the same verdict.

export const BENCH_AFTER = 2;
/** A probe slower than this counts as a failure: the planner gives every venue 2.5 s for a quote. */
export const SLOW_MS = 4_000;
/** Probe events kept for the ops view. */
const LOG_MAX = 50;

export type RouteName = string;
export type RouteState = { ok: boolean; fails: number; benched: boolean; lastMs: number; lastAt: number; lastErr: string; since: number };
export type HealthEvent = { at: number; route: RouteName; kind: "bench" | "unbench"; why: string };
type H = { routes: Map<RouteName, RouteState>; log: HealthEvent[] };

const g = globalThis as unknown as { __snRouteHealth?: H };
const H = (): H => (g.__snRouteHealth ??= { routes: new Map(), log: [] });

/** Records one probe; returns the transition it caused, if any ("bench" / "unbench"). */
export function recordProbe(route: RouteName, ok: boolean, ms: number, err = "", now = Date.now()): HealthEvent | null {
  const h = H();
  const pass = ok && ms <= SLOW_MS;
  const why = pass ? "" : err || (ok ? `slow: ${ms} ms` : "failed");
  const s = h.routes.get(route) ?? { ok: true, fails: 0, benched: false, lastMs: 0, lastAt: 0, lastErr: "", since: now };
  s.lastMs = ms;
  s.lastAt = now;
  s.ok = pass;
  s.lastErr = why;
  let ev: HealthEvent | null = null;
  if (pass) {
    s.fails = 0;
    if (s.benched) (s.benched = false), (s.since = now), (ev = { at: now, route, kind: "unbench", why: `answered in ${ms} ms` });
  } else {
    s.fails++;
    if (!s.benched && s.fails >= BENCH_AFTER) (s.benched = true), (s.since = now), (ev = { at: now, route, kind: "bench", why });
  }
  h.routes.set(route, s);
  if (ev) {
    h.log.push(ev);
    if (h.log.length > LOG_MAX) h.log.splice(0, h.log.length - LOG_MAX);
  }
  return ev;
}

/** Whether routing should skip `route` right now. Unknown routes (never probed) are never benched. */
export function routeBenched(route: RouteName): boolean {
  return !!g.__snRouteHealth?.routes.get(route)?.benched;
}

export function routeHealth(): { routes: Record<RouteName, RouteState>; log: HealthEvent[] } {
  const h = H();
  return { routes: Object.fromEntries(h.routes), log: [...h.log] };
}

/** For tests. */
export function resetRouteHealth(): void {
  g.__snRouteHealth = { routes: new Map(), log: [] };
}

/** Route names shared by the watchdog and the modules that skip a benched route. */
export const ROUTE = {
  avnu: "avnu-api",
  ekuboIndex: "ekubo-index",
  ekuboQuoter: "ekubo-quoter",
  router: "starkpad-router",
  rpc: (url: string) => `rpc:${(() => { try { return new URL(url).host; } catch { return url; } })()}`,
} as const;
