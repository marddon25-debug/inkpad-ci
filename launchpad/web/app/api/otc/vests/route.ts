import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { otcChain } from "@/lib/otc/config";
import { isSolAddress } from "@/lib/otc/b58";
import { evmVestsOf, solVestsOf } from "@/lib/server/otc/chain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/vests?chain=&owner=  the vesting positions `owner` is the beneficiary of.
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:vest:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const c = otcChain(q.get("chain"));
    const owner = q.get("owner") ?? "";
    if (!c?.otc) return NextResponse.json({ error: "The OTC desk is not deployed on that chain." }, { status: 404 });
    if (c.family === "evm" ? !isAddress(owner) : !isSolAddress(owner)) return NextResponse.json({ error: "owner is not an address on that chain" }, { status: 400 });
    const vests = c.family === "evm" ? await evmVestsOf(c, owner) : await solVestsOf(c, owner);
    return NextResponse.json({ vests }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("otc-vests", e, { vests: [] });
  }
}
