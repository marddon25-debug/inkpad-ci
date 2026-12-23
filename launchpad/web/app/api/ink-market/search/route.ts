import { NextResponse } from "next/server";
import { packRow } from "@/lib/inkpad/market";
import { inkIsSecret } from "@/lib/inkpad/secrets";
import { inkSearch } from "@/lib/inkpad/server/market";
import { callerIp } from "@/lib/server/apiError";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

/** GET /api/ink-market/search?q=: any token on Ink by its ticker, its name or its address. */
export async function GET(req: Request) {
  const said = new URL(req.url).searchParams.get("q") ?? "", q = said.trim().slice(0, 60);
  if (inkIsSecret(said)) return NextResponse.json({ rows: [] }, { headers: { "cache-control": "no-store" } }); // (the page asks for none: kept nowhere on the way)
  if (q.length < 1) return NextResponse.json({ rows: [] }, { headers: cdnHeaders(3_600, 86_400) });
  if (!rateLimit(`ink-search:${callerIp(req)}`, 90, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429, headers: { "cache-control": "no-store" } });
  try {
    return NextResponse.json({ rows: (await inkSearch(q)).map(packRow) }, { headers: cdnHeaders(30, 600) });
  } catch (e) {
    console.warn("[ink] search:", (e as Error)?.message);
    return NextResponse.json({ error: "Ink did not answer." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
