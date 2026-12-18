import "server-only";
import { ROUTE, routeBenched } from "../../starknet/routeHealth";

/**
 * One breaker for every AVNU call this server makes (prices, the planner's AVNU leg and probes, the aggregator's
 * AVNU path, the bridge router). 2026-12-06 12:49 UTC: AVNU answered this server's IP with HTTP 429 and nothing
 * backed off. Each user quote makes 4-6 AVNU calls (planner quote + build, aggregator quarter + full, probes),
 * every open swap box re-quotes every 20 s, and a failed price read was retried by the next caller at once
 * (hot tapes ask every 2 s), so the 429s kept themselves going.
 *
 * After a 429 (or a 5xx) every AVNU call answers a local 429 at once for Retry-After, else 15 s doubling per
 * refusal in a row up to 5 min; one good answer resets it. Callers already treat a non-ok answer as "no AVNU
 * quote" and use the other venues/sources, so a benched AVNU costs a quote nothing instead of 6 s timeouts.
 * At most AVNU_MAX requests are in flight; past that a call waits for a free one - for at most AVNU_QUEUE_MAX_MS,
 * then it gets the same local 429 (2026-12-17: background market reads kept all 6 slots busy, every bridge plan
 * waited behind them past its 20 s limit and "most of blockchains not working for the bridge"; a fresh process
 * planned the same route in 3.5 s). A caller that gets the 429 uses its other venues, as for a bench.
 */
export const AVNU_BENCH_MS = 15_000;
export const AVNU_BENCH_MAX_MS = 300_000;
export const AVNU_MAX = 6;
export const AVNU_QUEUE_MAX_MS = 4_000;

type S = { until: number; strikes: number; inflight: number; wait: (() => void)[]; refused: number; skipped: number; sent: number };
const g = globalThis as unknown as { __snAvnu?: S };
const S: S = (g.__snAvnu ??= { until: 0, strikes: 0, inflight: 0, wait: [], refused: 0, skipped: 0, sent: 0 });

const local429 = () => new Response("[]", { status: 429, headers: { "content-type": "application/json", "x-avnu-gate": "benched" } });

function bench(retryAfter: string | null) {
  const ra = Number(retryAfter);
  const ms = Number.isFinite(ra) && ra > 0 ? Math.min(AVNU_BENCH_MAX_MS, ra * 1000) : Math.min(AVNU_BENCH_MAX_MS, AVNU_BENCH_MS * 2 ** Math.min(S.strikes, 8));
  S.until = Math.max(S.until, Date.now() + ms);
  S.strikes++;
  S.refused++;
}

/** Wait for a free slot: true when one was handed over, false after AVNU_QUEUE_MAX_MS (the waiter leaves the line). */
function queueTurn(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const turn = () => { clearTimeout(t); resolve(true); };
    const t = setTimeout(() => {
      const i = S.wait.indexOf(turn);
      if (i !== -1) S.wait.splice(i, 1);
      resolve(false);
    }, AVNU_QUEUE_MAX_MS);
    S.wait.push(turn);
  });
}

/** fetch() for AVNU URLs, behind the breaker and the in-flight cap. Never throws for a bench: a local 429. */
export async function avnuFetch(url: string, init?: RequestInit): Promise<Response> {
  // Benched by the swap watchdog too (AVNU failing or hanging its probes, lib/server/starknet/swapWatchdog.ts): skipped
  // at once, so a quote uses the other venues instead of waiting out AVNU's time-outs. The watchdog's own probe is a
  // plain fetch, so it can see AVNU come back.
  if (Date.now() < S.until || routeBenched(ROUTE.avnu)) return (S.skipped++, local429());
  if (S.inflight >= AVNU_MAX && !(await queueTurn())) return (S.skipped++, local429());
  S.inflight++;
  try {
    if (Date.now() < S.until) return (S.skipped++, local429()); // benched while it waited
    S.sent++;
    const r = await fetch(url, init);
    if (r.status === 429 || r.status >= 500) bench(r.headers.get("retry-after"));
    else if (r.ok) S.strikes = 0;
    return r;
  } finally {
    S.inflight--;
    S.wait.shift()?.();
  }
}

/** For the owner's ops view and tests. */
export const avnuGateStats = () => ({ watchdogBenched: routeBenched(ROUTE.avnu), benchedForMs: Math.max(0, S.until - Date.now()), strikes: S.strikes, inflight: S.inflight, refused: S.refused, skipped: S.skipped, sent: S.sent });
