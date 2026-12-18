import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { otcChain } from "@/lib/otc/config";
import { isSolAddress } from "@/lib/otc/b58";
import { claimsOf } from "@/lib/server/otc/chain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/claims?chain=&vest=  a vest's claim history, newest first. `complete: false` = older
// history was not scanned (RPC limits), so the list may be partial; never shown as "no claims".
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:claims:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const c = otcChain(q.get("chain"));
    const vest = (q.get("vest") ?? "").trim();
    if (!c?.otc) return NextResponse.json({ error: "The OTC desk is not deployed on that chain." }, { status: 404 });
    if (c.family === "evm" ? !/^\d{1,20}$/.test(vest) : !isSolAddress(vest)) return NextResponse.json({ error: "bad vest id" }, { status: 400 });
    return NextResponse.json(await claimsOf(c, vest), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("otc-claims", e, {});
  }
}
