import { NextResponse } from "next/server";
import { stockBalances } from "@/lib/server/starknet/stockBalances";
import { stockRouteBConfig, stockRouteBEnabled } from "@/lib/server/starknet/stockRouteB";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?owner=0x… -> the stocks page's balances: USDC, S-USDG and every S- stock, in one multicall (~0.3 s cold).
export async function GET(req: Request) {
  if (!stockRouteBEnabled() || !stockRouteBConfig()) return NextResponse.json({ error: "Not found." }, { status: 404 }); // off = not there
  if (!rateLimit(`sn:sbal:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    return NextResponse.json(await stockBalances(new URL(req.url).searchParams.get("owner") ?? ""), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("stock balances", e);
  }
}
