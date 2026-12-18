import { NextResponse } from "next/server";
import { balancesCached } from "@/lib/server/starknet/tokens";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?owner=0x…[&extra=0x…,0x…] -> balances of core tokens, UniPad launches and extras. Answers within
// BALANCES_MS (6 s; 2026-12-07 it took 40-75 s): what missed it has no usd/logo ("-") and `partial` is set; a read
// whose balances themselves are late serves the owner's last answer (`stale`) or a 504 the client retries.
export async function GET(req: Request) {
  if (!rateLimit(`sn:bal:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    const extra = (u.searchParams.get("extra") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return NextResponse.json(await balancesCached(u.searchParams.get("owner") ?? "", extra), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet balances", e);
  }
}
