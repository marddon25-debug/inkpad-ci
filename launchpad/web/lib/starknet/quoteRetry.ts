// The STARKPad swap box's one quiet retry (pure: browser and node tests). A quote that failed for a reason that says
// nothing about the pair (the connection dropped, a gateway 502/503/504, the server's "couldn't reach Starknet" or
// "the network is slow") is asked once more after a short pause, inside the same 8 s budget, before the box shows an
// error. A failure about the trade itself (no route, not enough balance, launch protection) is shown at once.

export function isTransientQuoteMessage(msg: string): boolean {
  return /couldn't reach Starknet|network is slow|request failed \((?:502|503|504)\)|starknet swap failed|failed to fetch|load failed|networkerror|network request failed|fetch failed/i.test(msg);
}

export async function quoteWithOneRetry<T>(ask: () => Promise<T>, pauseMs = 700): Promise<T> {
  try {
    return await ask();
  } catch (e) {
    if (!isTransientQuoteMessage(String((e as Error)?.message ?? e))) throw e;
    await new Promise((r) => setTimeout(r, pauseMs));
    return ask();
  }
}

/** What the box says when its own 8 s budget runs out: transient by the rule above (never "no answer"; owner 2026-12-14:
 *  "sometimes it shows no answer for the price, make sure it never goes like that"). */
export const QUOTE_SLOW_MSG = "the network is slow to answer - try again in a moment";
/** A slow price is asked again on its own, sooner first: 1.5 s, 3 s, 6 s, 12 s, then every 20 s while the box is open
 *  with the same inputs. Meanwhile the box keeps the last price it had (an estimate, never signed). */
export const QUOTE_BACKOFF_MS = [1_500, 3_000, 6_000, 12_000, 20_000] as const;
export const quoteBackoffMs = (attempt: number): number => QUOTE_BACKOFF_MS[Math.max(0, Math.min(attempt, QUOTE_BACKOFF_MS.length - 1))];
/** A failed quote: "slow" (keep the last price, say "Getting the price…", retry after `retryInMs`) or "final" (a reason
 *  about the trade itself: no route, balance, launch protection; shown at once with its own words). */
export function quoteFailure(msg: string, attempt: number): { kind: "slow"; retryInMs: number } | { kind: "final" } {
  return isTransientQuoteMessage(msg) ? { kind: "slow", retryInMs: quoteBackoffMs(attempt) } : { kind: "final" };
}
