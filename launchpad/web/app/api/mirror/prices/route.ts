import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { mirrorPlanPrices } from "@/lib/server/mirrors";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/mirror/prices -> { prices: { TSLA: 402.3, ... } }: USD per whole raw token of every mirror
// the /owner mainnet deploy lists, from KyberSwap on its home chain (cached ~60 s).
export async function GET(req: Request) {
  try {
    if (!rateLimit(`mirror-prices:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    return NextResponse.json({ at: Date.now(), prices: await mirrorPlanPrices() }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("mirror-prices", e, {});
  }
}
