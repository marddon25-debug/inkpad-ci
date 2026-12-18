import { NextResponse } from "next/server";
import { isMoveChain, movePortfolio } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /api/move/portfolio?chain={key}&owner={0x…} - every UniPad market on that Move chain the
 *  address holds, with balance and value. Read-only; the address is public data. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const chain = url.searchParams.get("chain") ?? "";
  const owner = url.searchParams.get("owner") ?? "";
  if (!rateLimit(`move-portfolio:${callerIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  if (!isMoveChain(chain)) return NextResponse.json({ error: "not a Move launchpad" }, { status: 400 });
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(owner)) return NextResponse.json({ error: "Enter a 0x… address." }, { status: 400 });
  try {
    return NextResponse.json(await movePortfolio(chain, owner), { headers: { "cache-control": "no-store" } });
  } catch (e: any) {
    return apiFail("move-portfolio", e);
  }
}
