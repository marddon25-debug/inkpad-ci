import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { pairingReport } from "@/lib/server/pairing";

export const dynamic = "force-dynamic";
// See app/api/board/route.ts: without this Next files every upstream fetch in its Data Cache.
export const fetchCache = "force-no-store";

/** GET ?chain=<key> - every pairing asset the create page offers on that chain, grouped, with
 *  its deepest USDC/ETH pool and ± 2% depth. Cached five minutes per chain (lib/server/pairing.ts). */
async function getUncached(req: Request) {
  const chain = (new URL(req.url).searchParams.get("chain") ?? "").trim().slice(0, 32);
  if (!/^[a-z0-9-]{2,32}$/.test(chain)) return NextResponse.json({ error: "bad chain" }, { status: 400 });
  try {
    if (!rateLimit(`pairing:${callerIp(req)}`, 30, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    }
    const report = await pairingReport(chain);
    return NextResponse.json({ report }, { headers: cdnHeaders(60, 300) });
  } catch (e: any) {
    return apiFail("pairing", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 15000, 300000, (r) => getUncached(r));
}
