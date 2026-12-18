import { NextResponse } from "next/server";
import { zkSyncStatus } from "@/lib/server/zksync";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ZKSYNC } from "@/lib/zksync/profile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!rateLimit(`zksync-status:${callerIp(req)}`, 30, 60000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  try {
    const status = await zkSyncStatus();
    return NextResponse.json({ chain: ZKSYNC.key, chainId: ZKSYNC.chainId, ...status }, {
      status: status.networkReady ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json({ chain: ZKSYNC.key, chainId: 324, ready: false, error: "zkSync verification unavailable." }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
