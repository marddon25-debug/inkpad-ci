import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { STOCKS, STOCKS_VERIFIED_AT, findStock, stockKey } from "@/lib/stocks";
import { stockMarket, stockMarkets, stockState } from "@/lib/server/stocks";

export const dynamic = "force-dynamic";
// See app/api/trending/route.ts: without this every upstream fetch lands in Next's Data Cache.
export const fetchCache = "force-no-store";

// GET /api/stocks                         the catalog with live prices (cached ~90 s)
// GET /api/stocks?chain=&address=         one stock + its chart pool
// GET /api/stocks?chain=&address=&owner=  + the holder's live balances and the issuer switches
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const chain = q.get("chain");
  const address = q.get("address");
  try {
    if (!rateLimit(`stocks:${callerIp(req)}`, 90, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    if (!chain && !address) {
      const { at, data } = await stockMarkets();
      return NextResponse.json(
        { verifiedAt: STOCKS_VERIFIED_AT, pricedAt: at, stocks: STOCKS.map((s) => ({ ...s, market: data.get(stockKey(s)) ?? null })) },
        { headers: cdnHeaders(30, 120) },
      );
    }
    const stock = findStock(chain ?? "", address ?? "");
    if (!stock) return NextResponse.json({ error: "Not a listed tokenized stock." }, { status: 404 });
    const owner = q.get("owner");
    if (!owner) return NextResponse.json({ stock, market: await stockMarket(stock) }, { headers: cdnHeaders(30, 120) });
    // Holder state is per wallet and must be current: never cached.
    return NextResponse.json({ stock, state: await stockState(stock, owner) }, { headers: { "cache-control": "no-store" } });
  } catch (e: any) {
    return apiFail("stocks", e, {});
  }
}
