import { NextResponse } from "next/server";
import { STELLAR_LIVE, stellarChain } from "@/lib/chains";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { assertLive, snapshotAll } from "@/lib/server/stellar/history";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

// GET ?chain=… (or every live Stellar chain) -> index the pad and every market's holders, so the
// history keeps up even when nobody opens a page: the RPC keeps only ~7 days of events.
// No vercel.json crons exist in this app: schedule it externally (any cron hitting this URL at
// least daily). With CRON_SECRET set, callers must send `Authorization: Bearer <CRON_SECRET>`.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (secret) {
    if (req.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  } else if (!rateLimit(`stl:snapshot:${callerIp(req)}`, 2, 60_000)) {
    return NextResponse.json({ error: "slow down" }, { status: 429 });
  }
  try {
    const key = new URL(req.url).searchParams.get("chain");
    const chains = key ? [stellarChain(key)] : STELLAR_LIVE;
    const out = [];
    for (const cfg of chains) {
      assertLive(cfg);
      out.push(await snapshotAll(cfg));
    }
    return NextResponse.json({ ok: true, chains: out }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("stellar snapshot", e);
  }
}
