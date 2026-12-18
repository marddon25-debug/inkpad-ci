import { NextResponse } from "next/server";
import { stockRouteBConfig, stockRouteBConfigView, stockRouteBEnabled } from "@/lib/server/starknet/stockRouteB";
import { stocksPublic } from "@/lib/starknet/stockRouteBSafety";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// STARKPad stock route B, GET /config (design §11.2): addresses, stocks, fees, live Layerswap limits, the route's gates,
// the flag and health, cached 30 s. DARK: 404 unless STARKNET_STOCK_ROUTE_B=1 and stockRouteB.json holds a deployed
// route. The browser checks every order against its own bundled config, never against this answer.
export async function GET(req: Request) {
  if (!stockRouteBEnabled() || !stockRouteBConfig()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  // it lists every S- token: 404 until they are public (the page falls back to ?health=1, lib/client/stocksApi.ts)
  if (!stocksPublic(process.env.NEXT_PUBLIC_STARKNET_STOCKS_B, process.env.STOCK_ROUTE_B_STAGE)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`sn:srb:cfg:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    return NextResponse.json(await stockRouteBConfigView(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet stock route b config", e);
  }
}
