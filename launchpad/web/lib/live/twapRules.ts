// The TWAP schedule limits and their validation, split out of lib/live/twap.ts so lib/live/conditionTypes.ts (statically
// on every token page through lib/client/conditions) pulls only this, not the slice engine (load-speed 2026-11-11).
export const TWAP_MIN_INTERVAL_MS = 60_000;
export const TWAP_MAX_INTERVAL_MS = 7 * 86_400_000;
export const TWAP_MAX_DURATION_MS = 30 * 86_400_000;
export const TWAP_MIN_SLICES = 2;
export const TWAP_MAX_SLICES = 100;
export const TWAP_MAX_JITTER_PCT = 50;
/** null = a valid TWAP schedule (interval any value in range, not just the DCA presets). */
export function validateTwap(everyMs: number, rounds: number, jitterPct = 0, limitPrice?: number): string | null {
  if (!Number.isInteger(rounds) || rounds < TWAP_MIN_SLICES || rounds > TWAP_MAX_SLICES) return `A TWAP runs ${TWAP_MIN_SLICES} to ${TWAP_MAX_SLICES} slices.`;
  if (!Number.isFinite(everyMs) || everyMs < TWAP_MIN_INTERVAL_MS || everyMs > TWAP_MAX_INTERVAL_MS) return "Slices must be 1 minute to 7 days apart.";
  if (everyMs * rounds > TWAP_MAX_DURATION_MS) return "A TWAP can run for at most 30 days.";
  if (!Number.isFinite(jitterPct) || jitterPct < 0 || jitterPct > TWAP_MAX_JITTER_PCT) return `Random timing is 0 to ${TWAP_MAX_JITTER_PCT}%.`;
  if (limitPrice != null && !(limitPrice > 0 && limitPrice <= 1e12)) return "Enter a valid price limit.";
  return null;
}

