import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { FastError } from "@/lib/server/mirrorFast";
import { feeState, sweepFees } from "@/lib/server/mirrorFees";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET  /api/mirror/fees -> the sell router's fee ledger (earned / swept / sweepable, 6 dp USDG)
// POST /api/mirror/fees -> sweep the sell fees to the owner wallet (fixed destination: safe for anyone to trigger)
export async function GET(req: Request) {
  try {
    if (!rateLimit(`mirror-fees:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    return NextResponse.json(await feeState(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("mirror-fees", e, {});
  }
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`mirror-fees-sweep:${callerIp(req)}`, 3, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    return NextResponse.json(await sweepFees());
  } catch (e) {
    if (e instanceof FastError) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("mirror-fees-sweep", e, {});
  }
}
