import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { discoverAnswer } from "@/lib/server/discover";

export type { DiscoverAnswer, DiscoverSource, DiscoverToken } from "@/lib/server/discover";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE: see app/api/tokens/route.ts. Without it Next files every
// JSON-RPC POST this fan-out makes in the on-disk Data Cache for a year.
export const fetchCache = "force-no-store";
export const maxDuration = 60;

/** GET /api/discover: every launch on every live network, one shared cached answer (lib/server/discover.ts). */
export async function GET(req: Request) {
  if (!rateLimit(`discover:${callerIp(req)}`, 60, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  return NextResponse.json(await discoverAnswer(), { headers: cdnHeaders(15, 120) });
}
