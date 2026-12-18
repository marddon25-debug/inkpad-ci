// GET: where the tab-closed TWAP keeper stands, for the owner card (components/owner/DeployTwapExecutor.tsx): the
// executor, whether the key is set, the keeper's gas address and balance, open orders. Public data only; never the key.
import { NextResponse } from "next/server";
import { leaderReplay } from "@/lib/server/leader";
import { twapKeeperReport } from "@/lib/server/twapOnchain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET() {
  const replay = leaderReplay();
  if (replay) return replay;
  return NextResponse.json(await twapKeeperReport(), { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
