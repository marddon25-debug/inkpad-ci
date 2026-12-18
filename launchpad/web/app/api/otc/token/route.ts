import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { otcChain } from "@/lib/otc/config";
import { isSolAddress } from "@/lib/otc/b58";
import { evmTokenMeta, solTokenMeta } from "@/lib/server/otc/chain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/token?chain=&address=  symbol, name and decimals of a token / collection / mint.
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:tok:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const c = otcChain(q.get("chain"));
    const a = (q.get("address") ?? "").trim();
    if (!c) return NextResponse.json({ error: "unknown chain" }, { status: 400 });
    if (c.family === "evm" ? !isAddress(a) : !isSolAddress(a)) return NextResponse.json({ error: "not an address on this chain" }, { status: 400 });
    return NextResponse.json({ meta: c.family === "evm" ? await evmTokenMeta(c, a) : await solTokenMeta(c, a) });
  } catch (e) {
    return apiFail("otc-token", e, {});
  }
}
