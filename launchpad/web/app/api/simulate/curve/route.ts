import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { runCurveSimulation, curveStatus, simStatus } from "@/lib/server/simulate";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// Spawns forge/anvil, so it must be the node runtime and must never be prerendered.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

/**
 * The BONDING CURVE simulator.
 *
 * A sibling of ../route.ts rather than a mode of it. Both spawn a forge script against the
 * same forked chain and both share the fork, the queue and the result cache in
 * lib/server/simulate.ts - but they run DIFFERENT scripts producing DIFFERENT reports,
 * because a curve launch and an instant-LP launch have no token contract, no tax function
 * and no venue lifecycle in common. One endpoint returning two unrelated shapes behind a
 * discriminator would have been a worse lie than two endpoints.
 *
 * There is no cheaper path behind this either: no cached matrix, no TypeScript model of the
 * curve. Either a run happened or the caller gets an error.
 */

// GET -> can this box run it, what will it accept, and what does it default to
async function getUncached(req: Request) {
  try {
    if (!rateLimit(`simulate-curve-status:${callerIp(req)}`, 60)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const [base, curve] = await Promise.all([simStatus(), curveStatus()]);
    return NextResponse.json({ ...base, curveLimits: curve.limits, curveDefaults: curve.defaults });
  } catch (e: any) {
    return apiFail("curve simulate status", e);
  }
}

// POST { ...config, steps: [{ kind, size, actor }] } -> { report, meta, input }
export async function POST(req: Request) {
  try {
    // A curve run is a whole lifecycle - launch, a timeline of trades, a migration into a real
    // pair, two router legs and a dividend round - so it is the most expensive thing this app
    // can be asked to do. Limited harder than the single-trade endpoint next door.
    if (!rateLimit(`simulate-curve:${callerIp(req)}`, 5, 60_000)) {
      return NextResponse.json({ error: "Too many simulations - one run at a time, per box. Try again in a minute." }, { status: 429 });
    }
    const body = await readJsonCapped(req, 8192);
    return NextResponse.json(await runCurveSimulation(body));
  } catch (e: any) {
    // 4xx is author-controlled and worth surfacing verbatim: it carries the pad's own revert
    // (TaxCap(), LtDur(), BaseOnly(), ...), which is the most useful thing a creator can be
    // told about a configuration the contracts will not accept. 503/504 are ours - "not
    // installed here", "the fork would not boot", "it timed out" - and on this route the
    // operator is the audience, so they pass through rather than being generalised away.
    if (e?.status === 503 || e?.status === 504) {
      return NextResponse.json({ error: String(e.message ?? "the simulator is unavailable") }, { status: e.status });
    }
    return apiFail("curve simulate", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 30000, 600000, (r) => getUncached(r));
}
