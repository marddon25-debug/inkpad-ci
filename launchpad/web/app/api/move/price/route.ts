import { NextResponse } from "next/server";
import { isMoveChain, moveNativeUsd } from "@/lib/server/moveRead";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /api/move/price?chain={key} - USD per SUI/APT for a Move MAINNET launchpad: `{ usd, live }`.
 *  Test networks answer `{ usd: 0, live: false }` (their coins have no price). Display only. */
export async function GET(req: Request) {
  const chain = new URL(req.url).searchParams.get("chain") ?? "";
  if (!rateLimit(`move-price:${callerIp(req)}`, 60, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  if (!isMoveChain(chain)) return NextResponse.json({ error: "not a Move launchpad" }, { status: 400 });
  return NextResponse.json(await moveNativeUsd(chain), { headers: { "cache-control": "public, max-age=0, s-maxage=60, stale-while-revalidate=300" } });
}
