import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { creatorFees } from "@/lib/server/starknet/creatorFees";

// GET ?token=0x..&account=0x.. -> whether `account` is the Launchy-factory (or Qubyt) creator of `token`, what a claim pays it now
// (dry-run), and the one call to sign. Read-only; the claim is the wallet's own transaction. `fresh=1` (the card after a
// claim landed): never answered from what was read before the claim.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!rateLimit(`sn:creator-fees:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const u = new URL(req.url);
  const token = u.searchParams.get("token") ?? "", account = u.searchParams.get("account") ?? "";
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(token) || !/^0x[0-9a-fA-F]{1,64}$/.test(account)) return NextResponse.json({ error: "bad token or account" }, { status: 400 });
  try {
    return NextResponse.json({ fees: await creatorFees(token, account, { fresh: u.searchParams.get("fresh") === "1" }) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet:creator-fees", e);
  }
}
