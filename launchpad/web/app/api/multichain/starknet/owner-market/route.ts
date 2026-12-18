import { NextResponse } from "next/server";
import { homeFacts } from "@/lib/server/multichain/starknetSetupRunner";
import { mirrorTokens } from "@/lib/server/starknet/mirrors";

export const dynamic = "force-dynamic";

/** /owner/starknet-market's facts for an Arc token: its home price, pool and side fee, STRK's price, and its checked
 *  Starknet copy (lib/server/starknet/mirrors.ts; null = it has none yet). Read-only. */
export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  const facts = await homeFacts(token);
  if ("error" in facts) return NextResponse.json(facts, { status: 409, headers: { "cache-control": "no-store" } });
  const m = (await mirrorTokens().catch(() => [])).find((x) => x.arcToken.toLowerCase() === token.toLowerCase()) ?? null;
  return NextResponse.json({ ...facts, mirror: m ? { copy: m.copy, arcRouter: m.arcRouter, symbol: m.symbol, decimals: m.decimals } : null }, { headers: { "cache-control": "no-store" } });
}
