// "Does this token still trade on its STARKPad curve?" for the bundle desk. The read is asked once per run, before
// anything is planned or signed, so it must neither hang the run nor end it on one busy answer (owner 2026-12-17:
// "bundle is stuck again"; live log: "curve read 503"). Each try is bounded; a busy / failed try is asked again.
export const CURVE_READ_TIMEOUT_MS = 10_000;
const PAUSES = [700, 1_500, 3_000, 5_000];

export async function readOnCurve(
  url: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = (u, i) => fetch(u, i),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = CURVE_READ_TIMEOUT_MS,
): Promise<boolean> {
  let last = "no answer";
  for (let attempt = 0; attempt <= PAUSES.length; attempt++) {
    if (attempt) await sleep(PAUSES[attempt - 1]);
    try {
      const r = await fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) {
        const j = (await r.json()) as { curve?: unknown };
        // only a real answer decides the venue: never "not on the curve" from a malformed one
        if (typeof j?.curve === "boolean") return j.curve;
        last = "unreadable answer";
      } else {
        last = String(r.status);
        if (r.status < 500 && r.status !== 429 && r.status !== 408) break; // a refusal: asking again changes nothing
      }
    } catch { last = "no answer"; }
  }
  throw new Error(`The site is busy (curve read: ${last}). Nothing was sent - try again in a moment.`);
}
