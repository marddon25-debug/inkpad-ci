import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { FastError } from "@/lib/server/mirrorFast";
import { routeSell } from "@/lib/server/mirrorSellRoute";
import { settleOnce } from "@/lib/server/settleMemo";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 120;

// POST /api/mirror/route-sell { arcTx, landed? } -> sells a burn's real stock on Robinhood Chain and pays the seller
// USDC on Arc (lib/server/mirrorSellRoute.ts). Idempotent per burn.
export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-sell:${callerIp(req)}`, 600, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const body = (await readJsonCapped(req, 1_000)) as { landed?: unknown };
    return NextResponse.json(await settleOnce(`sell:${JSON.stringify(body)}`, () => routeSell(body, body?.landed === true)), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof FastError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-sell", e, {});
  }
}
