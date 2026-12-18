import { NextResponse } from "next/server";
import { stockHistory } from "@/lib/server/starknet/stockHistory";
import { stockRouteBConfig, stockRouteBEnabled } from "@/lib/server/starknet/stockRouteB";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?ticker=NVDA&range=1D|1M|3M|1Y -> the stocks page chart: { t: seconds[], c: closes[], prevClose, price }.
export async function GET(req: Request) {
  if (!stockRouteBEnabled() || !stockRouteBConfig()) return NextResponse.json({ error: "Not found." }, { status: 404 }); // off = not there
  if (!rateLimit(`sn:shist:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const q = new URL(req.url).searchParams;
  try {
    return NextResponse.json(await stockHistory(q.get("ticker") ?? "", q.get("range") ?? "1M"), { headers: { "cache-control": q.get("range") === "1D" ? "public, max-age=10" : "public, max-age=30" } });
  } catch (e) {
    return apiFail("stock history", e);
  }
}
