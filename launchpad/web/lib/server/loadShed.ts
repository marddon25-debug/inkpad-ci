import "server-only";
import { swr } from "./swr";

// Load-shedding helpers for the hot public routes (capacity pass 2026-12-07, scratchpad capacity-1000.md).
//
// coalesced(): identical requests inside `ms` share ONE computation and its serialized body: 1,000 viewers of one
//   token polling the same URL cost one read per window instead of 1,000. Only successes are kept (swr).
// gate(): a cap on concurrent expensive computations (quotes fan out to AVNU + Ekubo + RPC). Past the cap the caller
//   answers 503 + Retry-After at once instead of queueing work that starves the event loop for everyone else.

/** A JSON body computed once per `ms` per key, shared by every concurrent and following caller in that window. */
export function coalesced(key: string, ms: number, produce: () => unknown | Promise<unknown>): Promise<string> {
  return swr<string>(`coalesce:${key}`, ms, ms, async () => JSON.stringify(await produce()));
}

type Gate = { name: string; max: number; busy: number; refused: number; overflow?: number };
const gates = new Map<string, Gate>();

/** Take a slot in `name` (at most `max` at once). Returns the release function, or null when full. */
export function gate(name: string, max: number): (() => void) | null {
  let g = gates.get(name);
  if (!g) gates.set(name, (g = { name, max, busy: 0, refused: 0 }));
  g.max = max;
  if (g.busy >= g.max) { g.refused++; return null; }
  g.busy++;
  let done = false;
  return () => { if (!done) { done = true; g!.busy--; } };
}

/** Like gate(), but waits up to `waitMs` for a slot (polling every 50 ms) and then runs WITHOUT one rather than fail:
 *  for work that must never be refused (quotes, owner rule). The cap then only smooths bursts; `overflow` counts the
 *  runs that went past it. Always returns a release function. */
export async function gateOrWait(name: string, max: number, waitMs: number): Promise<() => void> {
  for (const end = Date.now() + waitMs; ;) {
    const r = gate(name, max);
    if (r) return r;
    if (Date.now() >= end) { const g = gates.get(name)!; g.overflow = (g.overflow ?? 0) + 1; return () => {}; }
    await new Promise((res) => setTimeout(res, 50));
  }
}

/** Ops/test view of every gate. */
export const gateStats = () => [...gates.values()].map((g) => ({ ...g }));

/** A positive integer from the environment, else the default. */
export function envInt(name: string, dflt: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : dflt;
}

/** The JSON response for a coalesced body. */
export const jsonBody = (body: string, cacheControl: string) =>
  new Response(body, { headers: { "content-type": "application/json", "cache-control": cacheControl } });
