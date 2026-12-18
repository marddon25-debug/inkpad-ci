import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { trendBar } from "@/lib/server/trendBar";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// See app/api/trending/route.ts: without this every fetch the route makes lands in the Data Cache.
export const fetchCache = "force-no-store";

const EMPTY = { at: 0, items: [], order: { "5m": [], "1h": [], "24h": [] }, chains: [], excluded: {} };

// The cross-chain trending bar. One shared server answer (lib/server/trendBar.ts) behind a CDN
// cache, so 10k viewers polling it cost the same as one: no RPC per visitor.
export async function GET(req: Request) {
  try {
    if (!rateLimit(`trendbar:${callerIp(req)}`, 30, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down.", ...EMPTY }, { status: 429 });
    }
    return NextResponse.json(await trendBar(), { headers: cdnHeaders(20, 120) });
  } catch (e: any) {
    return apiFail("trending-bar", e, EMPTY);
  }
}
