import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { QuoteError, signMirrorQuote } from "@/lib/server/mirrorQuote";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST /api/mirror/quote { chainId, user, token, side, usdcAmount | mirrorAmount }
// -> a 60 s MirrorDesk quote signed by the operator, priced off a live Solana route.
export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-quote:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const body = await readJsonCapped(req, 4_000);
    return NextResponse.json(await signMirrorQuote(body), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof QuoteError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-quote", e, {});
  }
}
