import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { lendView } from "@/lib/server/starknet/friendsLend";

// GET [?account=0x..] -> the friends lending pool: every listed token (price, supplied, lent out, USDC locked) and
// the account's own figures (friend or not, supplied, owed, USDC locked, balances). Read-only; every supply, borrow,
// repay and withdraw is the wallet's own transaction. `fresh=1` (after a transaction landed): never from the memo.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!rateLimit(`sn:lend:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const u = new URL(req.url);
  const account = u.searchParams.get("account") ?? "";
  if (account && !/^0x[0-9a-fA-F]{1,64}$/.test(account)) return NextResponse.json({ error: "bad account" }, { status: 400 });
  try {
    return NextResponse.json({ view: await lendView(account, { fresh: u.searchParams.get("fresh") === "1" }) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet:lend", e);
  }
}
