import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { FastError } from "@/lib/server/mirrorFast";
import { routeSellQuote } from "@/lib/server/mirrorSellRoute";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST /api/mirror/route-sell-quote { token, amount } -> { usdcOut, underBps, seconds } (nothing is sent)
export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-sellq:${callerIp(req)}`, 180, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    return NextResponse.json(await routeSellQuote(await readJsonCapped(req, 1_000)), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof FastError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-sellq", e, {});
  }
}
