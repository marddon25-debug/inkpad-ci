import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { FastError } from "@/lib/server/mirrorFast";
import { routeBuyQuote } from "@/lib/server/mirrorBuyRoute";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST /api/mirror/route-buy { user, token, usdcIn, ref? } -> the ONE Arc transaction that buys the real stock on
// Robinhood Chain, locks it and delivers the Uni token on Arc (lib/server/mirrorBuyRoute.ts).
export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-route:${callerIp(req)}`, 180, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    return NextResponse.json(await routeBuyQuote(await readJsonCapped(req, 1_000)), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof FastError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-route", e, {});
  }
}
