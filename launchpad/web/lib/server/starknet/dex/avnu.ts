import "server-only";

/**
 * The DEX's own AVNU fetch: a small breaker kept inside dex/ so the DEX never depends on the live
 * swap path's gate (lib/server/starknet/avnuGate.ts, which release snapshots may drop). After a 429
 * or a 5xx every DEX call to AVNU answers a local 429 at once for Retry-After, else 15 s doubling per
 * refusal in a row up to 5 min; one good answer resets it. At most 4 requests are in flight. Callers
 * treat a non-ok answer as "no AVNU floor". The per-minute cap is budgets.avnu (./budget).
 */
const BENCH_MS = 15_000;
const BENCH_MAX_MS = 300_000;
const MAX_INFLIGHT = 4;

type S = { until: number; strikes: number; inflight: number; wait: (() => void)[]; sent: number; skipped: number };
const g = globalThis as unknown as { __starkpadDexAvnu?: S };
const S: S = (g.__starkpadDexAvnu ??= { until: 0, strikes: 0, inflight: 0, wait: [], sent: 0, skipped: 0 });

const local429 = () => new Response("[]", { status: 429, headers: { "content-type": "application/json", "x-dex-avnu": "benched" } });

function bench(retryAfter: string | null): void {
  const ra = Number(retryAfter);
  const ms = Number.isFinite(ra) && ra > 0 ? Math.min(BENCH_MAX_MS, ra * 1000) : Math.min(BENCH_MAX_MS, BENCH_MS * 2 ** Math.min(S.strikes, 8));
  S.until = Math.max(S.until, Date.now() + ms);
  S.strikes++;
}

/** fetch() for AVNU URLs behind the DEX's breaker. Never throws for a bench: a local 429. */
export async function dexAvnuFetch(url: string, init?: RequestInit): Promise<Response> {
  if (Date.now() < S.until) return (S.skipped++, local429());
  if (S.inflight >= MAX_INFLIGHT) await new Promise<void>((r) => S.wait.push(r));
  S.inflight++;
  try {
    if (Date.now() < S.until) return (S.skipped++, local429());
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

export const dexAvnuStats = () => ({ benchedForMs: Math.max(0, S.until - Date.now()), strikes: S.strikes, inflight: S.inflight, sent: S.sent, skipped: S.skipped });
