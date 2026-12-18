import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { mirrorBoardForDisplay } from "@/lib/server/mirrors";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/mirror/board?chainId=  -> every listed mirror: price, reserve on Solana, supply on Arc,
// desk inventory (cached ~30 s server-side).
export async function GET(req: Request) {
  try {
    if (!rateLimit(`mirror-board:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const chainId = Number(new URL(req.url).searchParams.get("chainId"));
    return NextResponse.json(await mirrorBoardForDisplay(chainId), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("mirror-board", e, {});
  }
}
