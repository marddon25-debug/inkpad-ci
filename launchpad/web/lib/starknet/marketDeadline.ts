// A deadline for the Starknet token page's market read (lib/server/terminal.ts computeStarknet). Pure:
// scripts/sn-market-deadline.test.mjs.
//
// 2026-12-12: STARKPERPS (0x0487ac27...) launched 00:42 UTC with 3 trades; 25+ minutes later its page still showed
// "Reading the chart from the chain... SYNCING" with no trades, while the same build computed the full page in ~11 s in a
// fresh process. The page's full read awaited tokenMarket() with no deadline, and the market read waits on shared
// single-flights (lib/server/starknet/market.ts per token, prices.ts quoteUsd per quote: no overall deadline under them).
// One such flight that never settles pinned the token's whole terminal compute (swrCache + snShared single-flight), so
// every refresh joined it and only the quick partial copy was ever served; the swap watch never stored the token's
// trades either (it needs the market context that read sets: marketKnown). Past the deadline the page goes on without
// the market read: a launch's own read (lib/server/starknet/tape.ts launchMarket) gives its trades and price.

/** How long the page's full read waits for the market read (a cold read measured ~6 s; a busy server's 10-25 s). */
export const SN_MARKET_WAIT_MS = 25_000;

/** `p`'s value, or null when it rejects or is still pending after `ms` (then `onLate` runs once). `p` itself is never
 *  cancelled: a late answer still lands in its own caches for the next read. */
export function withinOrNull<T>(p: Promise<T>, ms: number, onLate?: () => void): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => {
      try { onLate?.(); } catch { /* a log line must never fail the read */ }
      r(null);
    }, ms);
  });
  return Promise.race([p.then((v) => v, () => null), late]).finally(() => clearTimeout(timer));
}

/** One log line per key per `everyMs` (a page refreshes every few seconds: a stuck read must not flood the log). */
export function logLimiter(everyMs = 600_000, max = 500): (key: string) => boolean {
  const at = new Map<string, number>();
  return (key: string) => {
    const now = Date.now();
    if (now - (at.get(key) ?? -Infinity) < everyMs) return false;
    at.delete(key);
    at.set(key, now);
    if (at.size > max) at.delete(at.keys().next().value!);
    return true;
  };
}

/** After a token's market read missed SN_MARKET_WAIT_MS, its next reads are cooled for this long (2026-12-14: 91 tokens'
 *  reads pending past 25 s at once while a crawler and board builds kept asking for more, 22 of 111 quotes timed out). */
export const SN_MARKET_COOL_MS = 120_000;
/** A user's page during a token's cooldown waits at most this long for the market read (it still joins the one read in
 *  flight; it never starts a queue of them), then uses the last market read that landed. */
export const SN_MARKET_COOL_WAIT_MS = 3_000;

/** Per-key cooldowns (bounded). */
export function cooldowns(ms = SN_MARKET_COOL_MS, max = 2000): { mark: (key: string, now?: number) => void; active: (key: string, now?: number) => boolean } {
  const until = new Map<string, number>();
  return {
    mark: (key, now = Date.now()) => {
      until.delete(key);
      until.set(key, now + ms);
      if (until.size > max) until.delete(until.keys().next().value!);
    },
    active: (key, now = Date.now()) => {
      const u = until.get(key);
      if (u === undefined) return false;
      if (u <= now) { until.delete(key); return false; }
      return true;
    },
  };
}

/** How the page's full read gets a token's market: "cached" (the last landed read only: background work on a cooled
 *  token, or any background work while the background RPC lane is backed up, so the indexer or a board build adds no
 *  read: backpressure, never a rejection), or wait up to `ms` for the (single-flight) read. A user's page always reads. */
export function marketWaitPlan(x: { cooled: boolean; background: boolean; backlogged?: boolean }): { mode: "cached" } | { mode: "wait"; ms: number } {
  if (x.background && (x.cooled || x.backlogged)) return { mode: "cached" };
  return { mode: "wait", ms: x.cooled ? SN_MARKET_COOL_WAIT_MS : SN_MARKET_WAIT_MS };
}
