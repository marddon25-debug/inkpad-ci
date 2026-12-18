// GET /api/elysium/fastexit/reserve: where UniPad's fast-exit reserve stands, for the owner card
// (components/owner/FastExitDeploy.tsx): its wallet address, limits, what it paid in the last 24 h and what is on its
// way home. Addresses and amounts only (all of it is public on chain); never the key. Answered by the leader machine.
import { NextResponse } from "next/server";
import { fillerReport } from "@/lib/server/fastExitFiller";
import { leaderReplay } from "@/lib/server/leader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET() {
  const replay = leaderReplay();
  if (replay) return replay;
  return NextResponse.json(await fillerReport(), { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
