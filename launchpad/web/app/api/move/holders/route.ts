import { NextResponse } from "next/server";
import { isMoveChain, moveHolders } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /api/move/holders?chain={sui|aptos|sui-mainnet|aptos-mainnet}&id={market id / token address}
 *  The largest holders of an UniPad Move market and their count (capped and cached server-side;
 *  `status: "unavailable"` when the source refused and nothing good is cached). */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const chain = url.searchParams.get("chain") ?? "";
  const id = url.searchParams.get("id") ?? "";
  if (!rateLimit(`move-holders:${callerIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  if (!isMoveChain(chain)) return NextResponse.json({ error: "not a Move launchpad" }, { status: 400 });
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(id)) return NextResponse.json({ error: "bad id" }, { status: 400 });
  try {
    // `fresh=1`: the page saw a new trade; re-read past the cache (bounded server-side to one read per 2.5 s).
    const fresh = url.searchParams.get("fresh") === "1";
    return NextResponse.json(await moveHolders(chain, id, { fresh }), { headers: { "cache-control": fresh ? "no-store" : "public, max-age=0, s-maxage=60, stale-while-revalidate=600" } });
  } catch (e: any) {
    return apiFail("move-holders", e, { status: "unavailable" });
  }
}
