import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ensureIndexer, indexerStatus } from "@/lib/server/tradeIndexer";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /api/trade-index - the trade indexer's state (followers, backfills, store size, memory).
 *  Also what starts the indexer at boot: instrumentation.ts asks it once the server listens. */
export async function GET(req: Request) {
  if (!rateLimit(`trade-index:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  ensureIndexer();
  return NextResponse.json(indexerStatus(), { headers: { "cache-control": "no-store" } });
}
