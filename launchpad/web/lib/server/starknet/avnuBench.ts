import "server-only";

/**
 * The swap watchdog's own note of "AVNU asked this server to wait" (HTTP 429, Retry-After). The watchdog probes AVNU
 * with a plain fetch; while a wait holds, it sends no probe. Kept apart from the AVNU request gate (avnuGate.ts) so
 * the watchdog builds and runs in a tree that ships without the gate: where the gate is loaded, its wait is read off
 * its process-wide state and honoured too; where it is not, only the watchdog's own wait applies and nothing breaks.
 */
export const AVNU_WAIT_MS = 15_000;
export const AVNU_WAIT_MAX_MS = 300_000;

type B = { until: number; strikes: number };
const g = globalThis as unknown as { __snAvnuBench?: B; __snAvnu?: { until?: number } };
const B = (): B => (g.__snAvnuBench ??= { until: 0, strikes: 0 });

/** AVNU answered the watchdog's probe with a 429: wait Retry-After, else 15 s doubling per refusal in a row, 5 min at most. */
export function noteAvnuRefused(retryAfter: string | null = null, now = Date.now()): number {
  const b = B();
  const ra = Number(retryAfter);
  const ms = Number.isFinite(ra) && ra > 0 ? Math.min(AVNU_WAIT_MAX_MS, ra * 1000) : Math.min(AVNU_WAIT_MAX_MS, AVNU_WAIT_MS * 2 ** Math.min(b.strikes, 8));
  b.until = Math.max(b.until, now + ms);
  b.strikes++;
  return ms;
}

/** AVNU answered: the next refusal starts from the short wait again. */
export function noteAvnuAnswered(): void {
  B().strikes = 0;
}

/** How long AVNU still asked this server to wait: the watchdog's own note, or the request gate's when it is loaded. */
export function avnuBenchedForMs(now = Date.now()): number {
  const gate = Number(g.__snAvnu?.until);
  return Math.max(0, B().until - now, Number.isFinite(gate) ? gate - now : 0);
}

/** For tests. */
export function resetAvnuBench(): void {
  g.__snAvnuBench = { until: 0, strikes: 0 };
}
