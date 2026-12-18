import { NextResponse } from "next/server";
import { isStellarContractShape, stellarChain } from "@/lib/chains";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { assertLive, holdersAnswer } from "@/lib/server/stellar/history";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?chain=&token=C…[&limit=50] -> holders replayed from the token's events, each re-read on chain.
export async function GET(req: Request) {
  if (!rateLimit(`stl:holders:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams;
    const cfg = stellarChain(q.get("chain"));
    assertLive(cfg);
    const token = q.get("token") ?? "";
    if (!isStellarContractShape(token)) return NextResponse.json({ error: "token must be a Stellar contract id (C…)" }, { status: 400 });
    const limit = Math.min(100, Math.max(1, Number(q.get("limit")) || 50));
    return NextResponse.json(await holdersAnswer(cfg, token, limit), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("stellar holders", e);
  }
}
