import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { FastError, fastVouchers } from "@/lib/server/mirrorFast";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST /api/mirror/fast-voucher { txHash } (a Robinhood Chain vault deposit)
// -> vouchers the depositor submits to the Arc hub's fastMint to receive the Uni token at once.
export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-fast:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const body = await readJsonCapped(req, 1_000);
    return NextResponse.json({ vouchers: await fastVouchers(body) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof FastError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-fast", e, {});
  }
}
