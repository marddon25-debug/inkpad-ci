import { NextResponse } from "next/server";
import { snRecentSwaps } from "@/lib/server/tradeIndexer";
import { HIDDEN_TOKENS } from "@/lib/server/starknet/external";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET -> { swaps: [{ t, s, v, h, at, y }] } newest first: the Live swaps strip's first paint. The same public, landed
// on-chain trades as the token tapes, read from storage only (one scan per 15 s however many people open Discover).
export async function GET(req: Request) {
  if (!rateLimit(`sn:recentswaps:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ swaps: [] }, { status: 429 });
  try {
    return NextResponse.json({ swaps: snRecentSwaps().filter((x) => !HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(x.t))) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet recent swaps", e);
  }
}
