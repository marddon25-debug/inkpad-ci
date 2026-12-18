import { NextResponse } from "next/server";
import { snipeState } from "@/lib/server/starknet/snipe";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?token=0x.. -> a STARKPad v7 token's anti-snipe buy tax as the chain holds it ({ bps, secs, opensAt, endsAt,
// whitelist, now }), or { snipe: null } for any other token (v7 off, not a v7 launch, the tax off). Reads only, cached
// briefly (lib/server/starknet/snipe.ts).
export async function GET(req: Request) {
  if (!rateLimit(`sn:snipe:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const token = new URL(req.url).searchParams.get("token") ?? "";
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(token)) return NextResponse.json({ error: "bad token" }, { status: 400 });
    const s = await snipeState(token);
    const snipe = s ? { bps: s.bps, secs: s.secs, opensAt: s.opensAt, endsAt: s.endsAt, whitelist: s.whitelist, now: s.now } : null;
    return NextResponse.json({ snipe }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet snipe", e);
  }
}
