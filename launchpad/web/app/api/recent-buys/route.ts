import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { recentBuys } from "@/lib/server/recentBuys";
import { isMoveChain } from "@/lib/server/moveRead";
import { requireChain } from "@/lib/chains";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  try {
    // The ticker polls every ~10s; this budget leaves room for a couple of open tabs
    // without letting a script drive the per-token trade scans.
    // 160/min: several viewers behind one carrier-NAT / office IP (the answer is one shared cached scan).
    if (!rateLimit(`recent-buys:${callerIp(req)}`, 160)) {
      return NextResponse.json({ error: "Too many requests", buys: [] }, { status: 429 });
    }
    const url = new URL(req.url);
    const c = requireChain(url.searchParams.get("chain")); // 400 rather than another chain's buys
    if (isMoveChain(c.key)) return NextResponse.json({ buys: [] }); // Move buys not indexed yet
    const since = Number(url.searchParams.get("since") ?? 0);
    // Shareable: the ticker no longer sends a per-tab `since` (it de-dupes on txHash itself), so
    // every visitor on a chain asks the same URL and the CDN answers the repeats.
    return NextResponse.json({ buys: await recentBuys(c.key, Number.isFinite(since) ? since : 0) }, { headers: cdnHeaders(10, 60) });
  } catch (e: any) {
    return apiFail("recent buys", e, { buys: [] });
  }
}
