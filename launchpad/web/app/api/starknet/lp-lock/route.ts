import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { lpLockView } from "@/lib/server/starknet/lpTimeLock";

// GET ?token=0x..[&account=0x..] -> the STARKPad LP lock card for a launch: its pool (takes outside liquidity or not,
// price) and the account's locked positions there (holdings, fees a claim pays now, unlock). Read-only; every lock,
// claim and withdraw is the wallet's own transaction. `fresh=1` (after a transaction landed): never from the memo.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!rateLimit(`sn:lp-lock:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const u = new URL(req.url);
  const token = u.searchParams.get("token") ?? "", account = u.searchParams.get("account") ?? "";
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(token) || (account && !/^0x[0-9a-fA-F]{1,64}$/.test(account))) return NextResponse.json({ error: "bad token or account" }, { status: 400 });
  try {
    return NextResponse.json({ view: await lpLockView(token, account, { fresh: u.searchParams.get("fresh") === "1" }) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet:lp-lock", e);
  }
}
