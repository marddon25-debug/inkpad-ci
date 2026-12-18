import { NextResponse } from "next/server";
import { EarlyRefused, earlyPermit } from "@/lib/server/starknet/earlyBuy";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// POST { token, buyer } -> an early-buy permit (StarkPadTokenV7.early_register call) for a wallet holding >= 0.1% of
// $STARKPAD before the launch and now. 503 until STARKPad v7 is deployed and the signer is configured.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(req: Request) {
  // each request costs several RPC reads (a binary search for the snapshot block): 10 per minute per IP
  if (!rateLimit(`sn:early-permit:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = (await readJsonCapped(req, 4096)) as { token?: unknown; buyer?: unknown } | null;
    return NextResponse.json({ ok: true, permit: await earlyPermit(body?.token, body?.buyer) });
  } catch (e) {
    if (e instanceof EarlyRefused) return NextResponse.json({ error: e.message }, { status: e.status });
    const status = (e as { status?: number })?.status;
    if (status === 413 || status === 400) return NextResponse.json({ error: status === 413 ? "request too large" : "bad request" }, { status });
    return NextResponse.json({ error: "early permit failed" }, { status: 500 });
  }
}
