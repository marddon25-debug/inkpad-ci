import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { FastError } from "@/lib/server/mirrorFast";
import { routeDeliver } from "@/lib/server/mirrorBuyRoute";
import { settleOnce } from "@/lib/server/settleMemo";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 90;

// POST /api/mirror/route-deliver { requestId, tag? } | { rhTx } -> delivers a route buy's Uni token on Arc (idempotent):
// { status: "pending" | "delivered" | "ccip" | "refunded", arcTx? }
export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-deliver:${callerIp(req)}`, 600, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const body = await readJsonCapped(req, 1_000);
    return NextResponse.json(await settleOnce(`deliver:${JSON.stringify(body)}`, () => routeDeliver(body)), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof FastError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-deliver", e, {});
  }
}
