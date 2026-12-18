/**
 * Pacing for windowed eth_getLogs sweeps against a public, per-IP rate-limited log RPC.
 *
 * Arc's public endpoint (rpc.mainnet.arc.io) answers `-32005 "rate limit exceeded"` INSIDE an
 * HTTP 200 once more than a couple of getLogs are in flight: measured 2026-10-16, 8 in parallel
 * = 9 of 48 answered, sequential ~3/s. A sweep window that fails is folded into [] by the
 * caller, so a too-wide sweep silently returns an empty tape for a token that has traded.
 */

/** Parallel getLogs windows for this chain: its configured `logConcurrency`, else `fallback`. */
export function logSweepConcurrency(cfg: { logConcurrency?: number }, fallback: number): number {
  const n = Math.floor(Number(cfg.logConcurrency));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, fallback) : fallback;
}

/** A process-wide cap on in-flight calls per key. Per-sweep concurrency alone does not bound a
 *  rate-limited RPC: the trade tapes of every open token, the recent-buys ticker and the feed's
 *  sweeps all run at once and their windows were refused together. Queued calls wait instead. */
const limiters = new Map<string, <T>(fn: () => Promise<T>) => Promise<T>>();
export function sharedLimiter(key: string, slots: number, minGapMs = 0): <T>(fn: () => Promise<T>) => Promise<T> {
  const hit = limiters.get(key);
  if (hit) return hit;
  let active = 0;
  let nextStart = 0; // earliest start of the next call (pacing, on top of the slot cap)
  const queue: Array<() => void> = [];
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= slots) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
    try {
      if (minGapMs > 0) {
        const planned = Math.max(nextStart, Date.now());
        nextStart = planned + minGapMs; // reserved now, so concurrent slots space out too
        if (planned > Date.now()) await new Promise((r) => setTimeout(r, planned - Date.now()));
        // A timer that fired late (a loaded event loop) started this call after `planned`: the next start is a full gap
        // after the REAL one. Paced from the plan, the next wait shrank by the lateness and two starts landed closer than
        // minGapMs (40 -> 20 ms in scripts/arc-log-sweep.test.mjs under a full test run; rpc.mainnet.arc.io refuses bursts).
        nextStart = Math.max(nextStart, Date.now() + minGapMs);
      }
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next(); // hand the slot straight to the next caller
      else active--;
    }
  };
  limiters.set(key, run);
  return run;
}

/** The getLogs gate for a chain: its process-wide shared limiter when the chain declares a
 *  rate-limited log RPC (`logConcurrency`), else a pass-through. Every log sweep on that chain -
 *  trade tapes, launch-time and fee-model scans - goes through the same slots. */
export function logGate(cfg: { key: string; logConcurrency?: number }): <T>(fn: () => Promise<T>) => Promise<T> {
  // Paced as well as capped: rpc.mainnet.arc.io refused 0 of 40 getLogs started 250 ms apart one
  // at a time, and refused most of a 2-wide stream (measured 2026-10-16). Other methods (getCode,
  // getBlock, eth_call) were not limited at ~10/s, so only log sweeps go through here.
  return cfg.logConcurrency ? sharedLimiter(`logs:${cfg.key}`, logSweepConcurrency(cfg, 8), LOG_GATE_GAP_MS) : (fn) => fn();
}
export const LOG_GATE_GAP_MS = 250;

/** True when an RPC error - or anything in its `cause` chain (viem wraps) - is a rate limit:
 *  JSON-RPC -32005, HTTP 429, or the providers' "rate limit" / "too many requests" text. */
export function isRateLimitError(e: unknown): boolean {
  let cur: any = e;
  for (let depth = 0; cur && depth < 6; depth++) {
    if (cur.code === -32005 || cur.status === 429) return true;
    const msg = `${cur.shortMessage ?? ""} ${cur.details ?? ""} ${cur.message ?? ""}`;
    if (/rate limit|too many requests/i.test(msg)) return true;
    cur = cur.cause;
  }
  return false;
}

/** Wait before retrying a rate-limited window: 400 ms, then 800 ms, plus up to 200 ms jitter so
 *  windows refused together do not all come back in the same instant. */
export function rateLimitBackoffMs(attempt: number, rand: () => number = Math.random): number {
  return 400 * 2 ** Math.max(0, Math.min(attempt, 3)) + Math.floor(rand() * 200);
}

/**
 * Earliest block in [lo, hi] where `hasCode(block)` is true (binary search; `hi` must have code).
 * A probe that throws is retried twice with backoff; if it still throws the answer is UNKNOWN
 * (null), never "no code" - guessing "no code" moves the result later than the real deploy
 * block, and a sweep that starts there misses every launch trade.
 */
export async function searchDeployBlock(
  lo: bigint,
  hi: bigint,
  hasCode: (block: bigint) => Promise<boolean>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<bigint | null> {
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    let has: boolean | null = null;
    for (let attempt = 0; attempt < 3 && has === null; attempt++) {
      try {
        has = await hasCode(mid);
      } catch {
        if (attempt < 2) await sleep(rateLimitBackoffMs(attempt));
      }
    }
    if (has === null) return null;
    if (has) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}
