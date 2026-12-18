import { NextResponse } from "next/server";
import { fastBalances } from "@/lib/server/starknet/fastBalances";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?owner=0x…[&tokens=0x…,0x…][&fresh=1] -> { owner, block, tag, at, raws: { [token]: "<raw integer>" | null } }
// The swap box's balances only: the core tokens, $STARKPAD and up to 16 named tokens in ONE multicall on the balance
// lane (two nodes, 1.5 s each), raw integer strings, no USD / logos / launch list (that stays /api/starknet/balances).
// `fresh=1`: a read made now (after a swap's receipt, Max, the first paint); without it a poll shares a 1 s answer.
// null = unknown (the page shows "-"), never 0.
export async function GET(req: Request) {
  if (!rateLimit(`sn:balfast:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url).searchParams;
    const tokens = (u.get("tokens") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return NextResponse.json(await fastBalances(u.get("owner") ?? "", tokens, { fresh: u.get("fresh") === "1" }), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet fast balances", e);
  }
}
