import { NextResponse } from "next/server";
import { packRow } from "@/lib/inkpad/market";
import { inkTokenMarket } from "@/lib/inkpad/server/market";
import { callerIp } from "@/lib/server/apiError";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

/** GET /api/ink-market/<address>: any token on Ink, the pools it is traded in and the ways that lead there. */
export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return NextResponse.json({ error: "Not an address." }, { status: 404, headers: cdnHeaders(3_600, 86_400) });
  if (!rateLimit(`ink-token:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429, headers: { "cache-control": "no-store" } });
  try {
    const t = await inkTokenMarket(address);
    if (!t) return NextResponse.json({ error: "There is no token at this address." }, { status: 404, headers: cdnHeaders(15, 60) });
    return NextResponse.json({ ...t, row: packRow(t.row) }, { headers: cdnHeaders(25, 60) });
  } catch (e) {
    console.warn("[ink] one token:", (e as Error)?.message);
    return NextResponse.json({ error: "Ink did not answer." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
