import { cachedGET, PART_HEADER } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { quoteUsdInfo } from "@/lib/server/prices";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** USD price of a native asset for the /dev curve preview: `{ usd, live }`. Display only. */
async function getUncached(req: Request) {
  const symbol = (new URL(req.url).searchParams.get("symbol") ?? "").toUpperCase();
  if (!/^[A-Z0-9]{2,8}$/.test(symbol)) return NextResponse.json({ error: "bad symbol" }, { status: 400 });
  const info = await quoteUsdInfo(symbol);
  // (an answer without a live price is passed on, never kept: the next one asks the market again)
  return NextResponse.json(info, { headers: { "cache-control": "no-store", ...(info.live ? {} : { [PART_HEADER]: "1" }) } });
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 10000, 120000, (r) => getUncached(r));
}
