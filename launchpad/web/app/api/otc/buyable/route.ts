import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { otcChain } from "@/lib/otc/config";
import { isSolAddress } from "@/lib/otc/b58";
import { buyableFor } from "@/lib/server/otc/chain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/buyable?chain=&listing=&buyer=  what this wallet can buy now under the listing's conditions.
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:buyable:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const c = otcChain(q.get("chain"));
    const listing = (q.get("listing") ?? "").trim();
    const buyer = (q.get("buyer") ?? "").trim();
    if (!c?.otc) return NextResponse.json({ error: "The OTC desk is not deployed on that chain." }, { status: 404 });
    const evm = c.family === "evm";
    if (evm ? !/^\d{1,20}$/.test(listing) || !isAddress(buyer) : !isSolAddress(listing) || !isSolAddress(buyer)) return NextResponse.json({ error: "bad listing or buyer" }, { status: 400 });
    return NextResponse.json(await buyableFor(c, listing, buyer), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("otc-buyable", e, {});
  }
}
