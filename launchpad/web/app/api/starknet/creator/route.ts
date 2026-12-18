import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { creatorTokens } from "@/lib/server/starknet/creatorTokens";

// GET ?account=0x.. -> the tokens this wallet created (STARKPad launches + Launchy-factory tokens), for the creator
// page. Read-only; what each pays is the per-token /api/starknet/creator-fees read.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!rateLimit(`sn:creator:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const account = new URL(req.url).searchParams.get("account") ?? "";
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(account)) return NextResponse.json({ error: "bad account" }, { status: 400 });
  try {
    return NextResponse.json(await creatorTokens(account), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet:creator", e);
  }
}
