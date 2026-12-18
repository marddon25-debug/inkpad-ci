import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { trendingFor } from "@/lib/server/trending";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN, requireChain } from "@/lib/chains";
import { isMoveChain } from "@/lib/server/moveRead";
import { moveTrendingFor } from "@/lib/server/moveTrending";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

const EMPTY = { trending: [], featured: [] };

export async function GET(req: Request) {
  const chain = new URL(req.url).searchParams.get("chain") ?? DEFAULT_CHAIN;
  try {
    // The rail polls every 30s per viewer; 40/min leaves room for chain switching and a
    // second tab without ever letting one IP drive the marketData fan-out.
    if (!rateLimit(`trending:${callerIp(req)}`, 40, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down.", ...EMPTY }, { status: 429 });
    }
    requireChain(chain); // 400 on a bad chain instead of a 500 out of clientsFor
    // Move chains rank their own on-chain feed (no GeckoTerminal data for our Move curves)
    if (isMoveChain(chain)) return NextResponse.json(await moveTrendingFor(chain), { headers: cdnHeaders(20, 120) });
    return NextResponse.json(await trendingFor(chain), { headers: cdnHeaders(30, 300) });
  } catch (e: any) {
    return apiFail("trending", e, EMPTY);
  }
}
