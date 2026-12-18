import { NextResponse } from "next/server";
import { stellarChain } from "@/lib/chains";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { assertLive, marketsAnswer } from "@/lib/server/stellar/history";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?chain=stellar-testnet[&limit=50] -> the pad's newest markets (live views, cached 10 s).
export async function GET(req: Request) {
  if (!rateLimit(`stl:markets:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams;
    const cfg = stellarChain(q.get("chain"));
    assertLive(cfg);
    const limit = Math.min(100, Math.max(1, Number(q.get("limit")) || 50));
    return NextResponse.json(await marketsAnswer(cfg, limit), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("stellar markets", e);
  }
}
