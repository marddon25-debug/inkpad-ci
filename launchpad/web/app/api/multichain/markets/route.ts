import { NextResponse } from "next/server";
import { listMarkets, marketsFor } from "@/lib/server/multichain/marketRegistry";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** The remote markets the automatic setup created (lib/server/multichain/marketRegistry.ts): every one, for the
 *  keeper's auto-discovery (`{ markets }`, with status), or one token's tradable ones (`?home=&token=`) for its page. */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const home = Number(u.searchParams.get("home"));
  const token = u.searchParams.get("token") ?? "";
  try {
    const markets = home && /^0x[0-9a-fA-F]{40}$/.test(token) ? await marketsFor(home, token) : await listMarkets();
    return NextResponse.json({ markets }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ markets: [], error: "registry unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
