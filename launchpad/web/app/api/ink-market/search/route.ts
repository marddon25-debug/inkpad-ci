import { NextResponse } from "next/server";
import { packRow } from "@/lib/inkpad/market";
import { inkSearch } from "@/lib/inkpad/server/market";
import { cdnHeaders } from "@/lib/server/cdnCache";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

/** GET /api/ink-market/search?q=: any token on Ink by its ticker, its name or its address. */
export async function GET(req: Request) {
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 60);
  if (q.length < 1) return NextResponse.json({ rows: [] }, { headers: cdnHeaders(3_600, 86_400) });
  try {
    return NextResponse.json({ rows: (await inkSearch(q)).map(packRow) }, { headers: cdnHeaders(30, 600) });
  } catch (e) {
    console.warn("[ink] search:", (e as Error)?.message);
    return NextResponse.json({ error: "Ink did not answer." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
