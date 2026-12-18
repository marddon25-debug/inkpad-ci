// GET /api/starknet/tape-health - the STARKPad trade tape's watchdog metric (2026-12-08 tape-lag fix), INTERNAL: the
// server's own machine only (a request through the Cloudflare tunnel carries cf-connecting-ip and gets a 404). Per token
// the tape lag in seconds (newest trade the chain showed in an accepted block vs the newest one stored; 0 = live), the
// chain-wide swap watch's distance from the head, the tape RPC lane's counters and the forced catch-ups. In memory, no
// chain read. `?max=<s>`: 503 when any token's lag or the watch itself is over <s> (for a probe / uptime check).
import { snTapeLag, snTermRuns60s } from "@/lib/server/tradeIndexer";
import { loopLag } from "@/lib/server/loopLag";
import { rpcSlotStats } from "@/lib/server/starknet/rpc";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  const h = req.headers;
  // (2026-12-09: the guard also refused on x-forwarded-for, which the Next server itself sets on EVERY request, so the
  // route answered 404 to this machine too and no probe could ever read it. Cloudflare's own headers are the test.)
  if (h.get("cf-connecting-ip") || h.get("cf-ray")) return new Response("Not found", { status: 404 });
  const v = snTapeLag();
  const watchLagS = Math.round(v.watch.behindBlocks * 1.7);
  const maxRaw = new URL(req.url).searchParams.get("max");
  const max = maxRaw !== null && /^\d{1,6}$/.test(maxRaw) ? Number(maxRaw) : null;
  const stale = v.watch.lastAt > 0 ? Math.round((Date.now() - v.watch.lastAt) / 1000) : null;
  const bad = max !== null && (v.maxLagS > max || watchLagS > max || stale === null || stale > max);
  // `slots`: the shared RPC lane right now (in flight / background in flight / waiting), for the same probe.
  // `loop`: the event loop's lag over the last 30 s window (p50/p99/max ms, `elu` = share of time busy, `nowMaxMs` =
  // the current window so far; null for the first 30 s after boot). `termRuns60s`: Starknet page recomputes the
  // indexer started in the last minute (its main CPU cost). 2026-12-14: quotes stalled on a busy loop, not on RPC.
  return Response.json({ ok: !bad, watchLagS, watchStaleS: stale, slots: rpcSlotStats(), loop: loopLag(), termRuns60s: snTermRuns60s(), ...v }, { status: bad ? 503 : 200, headers: { "cache-control": "no-store" } });
}
