import { NextResponse } from "next/server";
import { packRow } from "@/lib/inkpad/market";
import { inkMarket } from "@/lib/inkpad/server/market";
import { callerIp } from "@/lib/server/apiError";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

/** GET /api/ink-market: the tokens of all of Ink that are traded today, are new or are worth the most. `at`: when their prices
 *  were read. `part`: more is on its way. An old copy is handed out at once while a new one is made (the page asks again a
 *  moment later). */
export async function GET(req: Request) {
  if (!rateLimit(`ink-market:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429, headers: { "cache-control": "no-store" } });
  try {
    const { at, eth, rows, part } = await inkMarket();
    return NextResponse.json({ at, eth, ...(part ? { part } : {}), rows: rows.map(packRow) }, { headers: part ? cdnHeaders(5, 86_400) : cdnHeaders(25, 86_400) });
  } catch (e) {
    console.warn("[ink] list of all tokens:", (e as Error)?.message);
    return NextResponse.json({ error: "Ink did not answer." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
