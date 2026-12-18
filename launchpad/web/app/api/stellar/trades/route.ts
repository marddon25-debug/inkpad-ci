import { NextResponse } from "next/server";
import { isStellarContractShape, stellarChain } from "@/lib/chains";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { assertLive, tradesAnswer } from "@/lib/server/stellar/history";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?chain=&token=C… -> the token's curve trades from the durable index (refreshed first).
export async function GET(req: Request) {
  if (!rateLimit(`stl:trades:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams;
    const cfg = stellarChain(q.get("chain"));
    assertLive(cfg);
    const token = q.get("token") ?? "";
    if (!isStellarContractShape(token)) return NextResponse.json({ error: "token must be a Stellar contract id (C…)" }, { status: 400 });
    return NextResponse.json(await tradesAnswer(cfg, token), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("stellar trades", e);
  }
}
