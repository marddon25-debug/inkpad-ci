import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// GET (x-sn-cond-auth: the platform account's own signature) -> OwnerStats (lib/ownerStats.ts): traders, volume,
// trades, fees per product and per day, top tokens, launches, referral payouts, stock orders.
//
// Owner only: the same signed capability as the points CSV (one SNIP-12 signature per session, checked by the
// platform account's own is_valid_signature, remembered until it expires). Read-only, from what the site already
// stores; computed on request, one answer kept 10 minutes (lib/server/ownerStats.ts). Nothing here runs at boot,
// on a timer, or against a chain.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const no = { "cache-control": "private, no-store" };

export async function GET(req: Request) {
  if (!rateLimit(`owner:stats:${callerIp(req)}`, 12, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: no });
  try {
    const { V2 } = await import("@/lib/starknet/v2");
    const { snConditionAuthorized } = await import("@/lib/server/starknet/conditions");
    if (!(await snConditionAuthorized(req, V2.platformRecipient))) return NextResponse.json({ error: "owner only: sign with the platform account" }, { status: 403, headers: no });
    const { ownerStats } = await import("@/lib/server/ownerStats");
    return NextResponse.json(await ownerStats(), { headers: no });
  } catch (e) {
    return apiFail("owner stats", e);
  }
}
