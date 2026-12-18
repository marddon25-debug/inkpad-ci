// GET /api/elysium/fastexit: what the page needs to offer the zero-fee fast exit honestly.
//   status  per asset: is its pair deployed (read on chain), and what UniPad's own reserve can pay right now
//           (null = no reserve running for it). The page offers "paid in seconds" only from these numbers.
//   orders  open HYPE orders a HyperEVM -> Elysium deposit can pay out on its way (lib/server/fastExitOrders.ts)
// The reserve runs on the leader machine only, so a follower hands the request to it (lib/server/leader.ts).
import { NextResponse } from "next/server";
import { FAST_EXIT_OFF, type FastAsset, type FastExitStatus } from "@/lib/bridge/fastExit";
import { pairLive } from "@/lib/server/fastExitChain";
import { fillerAddress, reserveStatus } from "@/lib/server/fastExitFiller";
import { openFastExitOrders } from "@/lib/server/fastExitOrders";
import { leaderReplay } from "@/lib/server/leader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export async function GET() {
  const replay = leaderReplay();
  if (replay) return replay;
  const status: FastExitStatus = { HYPE: { ...FAST_EXIT_OFF.HYPE }, USDC: { ...FAST_EXIT_OFF.USDC } };
  for (const a of ["HYPE", "USDC"] as FastAsset[]) {
    const live = await pairLive(a);
    status[a] = { live, reserve: live ? reserveStatus(a) : null };
  }
  const now = Math.floor(Date.now() / 1000);
  // `live` is kept for older pages: the HYPE pair's state
  if (!status.HYPE.live) return NextResponse.json({ live: false, status, reserve: fillerAddress(), orders: [], now }, { headers });
  try {
    return NextResponse.json({ live: true, status, reserve: fillerAddress(), orders: await openFastExitOrders(), now }, { headers });
  } catch {
    // a deposit without matches is an ordinary deposit: say "none" rather than fail the page
    return NextResponse.json({ live: true, status, reserve: fillerAddress(), orders: [], error: "orders unavailable", now }, { status: 200, headers });
  }
}
