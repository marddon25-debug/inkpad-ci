import { NextResponse } from "next/server";
import { scanApprovals } from "@/lib/server/approvals";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// GET ?chain=…&address=0x… -> the wallet's live token approvals.
// Read-only: this endpoint never signs or sends anything. Revoking is a transaction the
// user's own wallet makes from the client.
export async function GET(req: Request) {
  // A scan is a full-history log query plus a multicall, so it is real work per request.
  if (!rateLimit(`approvals:${callerIp(req)}`, 20)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const url = new URL(req.url);
  try {
    const scan = await scanApprovals(url.searchParams.get("chain") ?? "", url.searchParams.get("address") ?? "");
    return NextResponse.json(scan);
  } catch (e: any) {
    return apiFail("approvals", e, { approvals: [], truncated: false, fullHistory: false });
  }
}
