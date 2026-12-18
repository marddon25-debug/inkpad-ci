import { NextResponse } from "next/server";
import { runSimulation, simStatus } from "@/lib/server/simulate";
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
 * The launch simulator.
 *
 * POST runs `contracts/script/Simulate.s.sol` against a forked BSC and returns what the
 * contracts actually did. There is no cheaper path behind this endpoint: no cached
 * matrix to interpolate, no TypeScript model of the tax. Either a run happened or the
 * caller gets an error, because a fabricated number here would be worse than nothing.
 *
 * A run costs a forked EVM and a serial queue slot, so it is rate limited harder than a
 * read endpoint and the input is clamped in lib/server/simulate.ts before anything spawns.
 */

// GET -> can this box run it, and what will it accept
export async function GET(req: Request) {
  try {
    if (!rateLimit(`simulate-status:${callerIp(req)}`, 60)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    return NextResponse.json(await simStatus());
  } catch (e: any) {
    return apiFail("simulate status", e);
  }
}

// POST { ...config, trade: { side, route, size, sellPct, atSec } } -> { report, meta, input }
export async function POST(req: Request) {
  try {
    // Six a minute. A run is seconds of CPU and a queue slot, and the result cache means
    // re-reading the SAME scenario costs nothing, so this only bites on churn.
    if (!rateLimit(`simulate:${callerIp(req)}`, 6, 60_000)) {
      return NextResponse.json({ error: "Too many simulations - one run at a time, per box. Try again in a minute." }, { status: 429 });
    }
    const body = await readJsonCapped(req, 4096);
    return NextResponse.json(await runSimulation(body));
  } catch (e: any) {
    // 4xx here is author-controlled and worth surfacing verbatim: it carries the
    // launcher's own revert (TaxCap(), SkimWithoutVault(), ...), which is the most useful
    // thing a creator can be told about a configuration the contracts will not accept.
    //
    // 503/504 are also OURS - "the engine is not installed here", "the fork would not
    // boot", "it timed out". apiFail would replace those with a generic string to avoid
    // leaking infra, but on this route the operator IS the audience and a silent
    // "simulate failed" tells them nothing about which of four things to go fix. The
    // messages are authored in lib/server/simulate.ts and pass through redact().
    if (e?.status === 503 || e?.status === 504) {
      return NextResponse.json({ error: String(e.message ?? "the simulator is unavailable") }, { status: e.status });
    }
    return apiFail("simulate", e);
  }
}
