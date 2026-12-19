import { NextResponse } from "next/server";
import { snBigBuys } from "@/lib/server/tradeIndexer";
import { HIDDEN_TOKENS } from "@/lib/server/starknet/external";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** At least $1,000; at most the last 24 h (owner big-buy alerts; the same public on-chain trades as the tapes). */
export const BIG_BUY_MIN_USD = 1_000;
const DAY_S = 86_400;

// GET ?min=1000&since=<unix s> -> { buys: [{ token, symbol, trade }] } newest first, stored trades only
export async function GET(req: Request) {
  if (!rateLimit(`sn:bigbuys:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    const now = Math.floor(Date.now() / 1000);
    const min = Math.max(BIG_BUY_MIN_USD, Math.min(1e9, Number(u.searchParams.get("min")) || BIG_BUY_MIN_USD));
    const since = Math.max(now - DAY_S, Math.min(now, Math.trunc(Number(u.searchParams.get("since")) || now - DAY_S)));
    return NextResponse.json({ min, since, buys: snBigBuys(min, since).filter((b) => !HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(b.token))) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet big buys", e);
  }
}
