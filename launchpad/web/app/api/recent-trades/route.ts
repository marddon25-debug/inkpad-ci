import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { recentTrades } from "@/lib/server/recentBuys";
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

/** GET ?chain= - the newest buys AND sells across a chain's recent tokens (the live activity
 *  feed). Shares one cached scan per chain with /api/recent-buys (see lib/server/recentBuys.ts). */
export async function GET(req: Request) {
  try {
    // The feed polls every ~2.5s (24/min per tab). 40/min 429'd the second viewer behind one carrier-NAT or
    // office IP; the answer is one shared 15 s scan per chain, so a script gains nothing from more.
    if (!rateLimit(`recent-trades:${callerIp(req)}`, 160)) {
      return NextResponse.json({ error: "Too many requests", trades: [] }, { status: 429 });
    }
    const url = new URL(req.url);
    const c = requireChain(url.searchParams.get("chain")); // 400 rather than another chain's trades
    if (isMoveChain(c.key)) return NextResponse.json({ trades: [] }); // Move trades not indexed yet
    const since = Number(url.searchParams.get("since") ?? 0);
    // Shareable: no per-tab `since` is needed (the client de-dupes on txHash), so every visitor
    // on a chain asks the same URL and the CDN answers the repeats.
    return NextResponse.json({ trades: await recentTrades(c.key, Number.isFinite(since) ? since : 0) }, { headers: cdnHeaders(3, 30) });
  } catch (e: any) {
    return apiFail("recent trades", e, { trades: [] });
  }
}
