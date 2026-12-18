// Client side of POST /api/starknet/swap/batch: a bundle's per-wallet plans in a few requests instead of one per wallet
// (the single plan routes allow 60 a minute per visitor; wallet 61 of a bundle used to fail with "slow down").
import { withBase } from "@/lib/basePath";
import type { PlanBatchLeg } from "@/lib/server/starknet/planBatch";

export type { PlanBatchLeg };
export type PlanBatchResult<P> = { ok: true; plan: P } | { ok: false; error: string };

/** Legs per request (the route takes at most 100). */
const CHUNK = 50;
/** Requests at once. */
const LANES = 2;
/** A 429 / 503 is retried this many times, waiting what the server asks (2-10 s). Planning sends nothing, so a retry is
 *  always safe. */
const RETRIES = 6;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function post<P>(legs: PlanBatchLeg[]): Promise<PlanBatchResult<P>[]> {
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try {
      r = await fetch(withBase("/api/starknet/swap/batch"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ legs }), signal: AbortSignal.timeout(120_000) });
    } catch (e) {
      if (attempt < RETRIES) { await wait(2_000); continue; }
      throw e;
    }
    if ((r.status === 429 || r.status === 503) && attempt < RETRIES) {
      const s = Number(r.headers.get("retry-after"));
      await wait(Math.min(10, Math.max(2, Number.isFinite(s) ? s : 3)) * 1000);
      continue;
    }
    // a gateway error (502/504: the proxy lost the server's answer) is retried once after 2 s: planning sends nothing
    // (live log 2026-12-12: "Planning failed (502)" ended a run that a second try would have planned)
    if ((r.status === 502 || r.status === 504) && attempt < 1) { await wait(2_000); continue; }
    const j = (await r.json().catch(() => ({}))) as { results?: PlanBatchResult<P>[]; error?: string };
    if (!r.ok || !Array.isArray(j.results) || j.results.length !== legs.length) throw new Error(j.error || `planning failed (${r.status})`);
    return j.results;
  }
}

/** Every leg's plan, in leg order. A leg that could not be planned comes back `{ ok: false, error }`; a whole request that
 *  fails after its retries fails only its own legs. `onChunk` reports progress (legs planned so far). */
export async function planBatch<P>(legs: PlanBatchLeg[], onChunk?: (done: number) => void): Promise<PlanBatchResult<P>[]> {
  const out = new Array<PlanBatchResult<P>>(legs.length);
  const starts = Array.from({ length: Math.ceil(legs.length / CHUNK) }, (_, k) => k * CHUNK);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(LANES, starts.length) }, async () => {
    while (next < starts.length) {
      const at = starts[next++];
      const part = legs.slice(at, at + CHUNK);
      const res = await post<P>(part).catch((e): PlanBatchResult<P>[] => part.map(() => ({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) })));
      res.forEach((x, k) => { out[at + k] = x; });
      done += part.length;
      onChunk?.(done);
    }
  }));
  return out;
}

/** A send that the site's RPC door refused before relaying it ("busy - try again", JSON-RPC -32005) reached no node, so
 *  sending the same transaction again is safe. Every other send error may have reached a node: never re-sent. */
export const refusedAtDoor = (e: unknown): boolean => /busy - try again|-32005/.test(String((e as Error)?.message ?? e));
