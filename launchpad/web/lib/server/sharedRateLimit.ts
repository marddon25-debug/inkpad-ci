import "server-only";
// A per-IP limit that holds across BOTH machines, for the few endpoints that spend the server's own gas (relayed
// mints / fills). `rateLimit` (lib/server/comments.ts) counts in process memory, so with two Fly machines every
// limit was really 2x, and a deploy reset it. Here each allowed request takes one of `max` slots in the current
// window, as a KV claim (SET NX with an expiry), so the keys clean themselves up and two machines can't both hand
// out the same slot. Only for low-volume paths: a request costs up to (slots in use + 1) KV calls.
import { KV_ENABLED, kvClaim } from "./kv";
import { rateLimit } from "./comments";

export async function rateLimitShared(key: string, max: number, windowMs = 60_000): Promise<boolean> {
  // The local limit first: free, and it stops a burst before it reaches KV.
  if (!rateLimit(key, max, windowMs)) return false;
  if (!KV_ENABLED) return true;
  const slot = Math.floor(Date.now() / windowMs);
  const id = `${process.pid}:${Math.random().toString(36).slice(2)}`;
  const ttl = Math.ceil(windowMs / 1000) + 1;
  try {
    for (let i = 0; i < max; i++) if (await kvClaim(`rl2:${key}:${slot}:${i}`, id, ttl)) return true;
    return false;
  } catch {
    // The store did not answer: the per-process limit above still applies (fail open, never lock users out).
    return true;
  }
}
