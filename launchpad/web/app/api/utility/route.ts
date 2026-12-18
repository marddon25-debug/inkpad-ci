import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { probeUtilityState } from "@/lib/server/read";
import { rateLimit } from "@/lib/server/comments";
import { callerIp } from "@/lib/server/apiError";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// Fresh reachability check for a utility link (bypasses the 5-min cache).
async function getUncached(req: Request) {
  // Unauthenticated + bypasses the cache → could be abused as an outbound-request
  // oracle/amplifier. Bound per-IP so it can't tie up sockets or hammer third parties.
  if (!rateLimit(`utility:${callerIp(req)}`, 30)) {
    return NextResponse.json({ live: false, valid: false, error: "rate limited" }, { status: 429 });
  }
  const url = new URL(req.url).searchParams.get("url") ?? "";
  if (!/^https?:\/\/.+/i.test(url)) return NextResponse.json({ live: false, state: "none", valid: false });
  try {
    // `state` is what the probe LEARNED ("live" | "down" | "none"); `live` is the boolean it
    // always sent and is kept beside it. A caller that renders a verdict must read `state`:
    // `live: false` is also the answer when our own egress failed, and publishing that as
    // "Offline" is a claim about somebody else's product made from our own network. See
    // UtilityState in lib/server/read.ts.
    const state = await probeUtilityState(url);
    return NextResponse.json({ live: state === "live", state, valid: true }, { headers: cdnHeaders(60, 600) });
  } catch {
    return NextResponse.json({ live: false, state: "none", valid: true });
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 60000, 600000, (r) => getUncached(r));
}
