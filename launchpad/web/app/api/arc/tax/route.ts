import { NextResponse } from "next/server";
import { taxRows } from "@/lib/server/creatorTax";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { PLATFORM_FEE_OWNER } from "@/lib/platformFees";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Waiting creator tax + held platform fees per Arc launch (lib/server/creatorTax.ts). Read-only, public chain data;
// the page offers Collect only to the deployer and the platform owner. `?token=` narrows to one launch.
export async function GET(req: Request) {
  if (!rateLimit(`arc-tax:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const token = new URL(req.url).searchParams.get("token")?.toLowerCase() ?? "";
    const rows = await taxRows();
    const out = token ? rows.filter((r) => r.token.toLowerCase() === token) : rows;
    return NextResponse.json({ owner: PLATFORM_FEE_OWNER, rows: out }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return apiFail("arc-tax", e, { rows: [] });
  }
}
