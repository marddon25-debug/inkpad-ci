import { NextResponse } from "next/server";
import { feesWaiting, holderRewards, rewardsInfo } from "@/lib/server/starknet/rewards";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?token=0x..[&account=0x..] -> a v2 token's holder rewards, fees and launch protection, or
// { rewards: null } for any other token.
// GET ?waiting=1 -> every v2 launch with fees waiting (the owner dashboard's Starknet panel).
// GET ?holder=0x.. -> every v2 launch where that wallet has rewards to claim, and the calls to claim them all.
export async function GET(req: Request) {
  if (!rateLimit(`sn:rewards:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    if (u.searchParams.get("waiting")) return NextResponse.json({ rows: await feesWaiting() }, { headers: { "cache-control": "no-store" } });
    const holder = u.searchParams.get("holder");
    if (holder !== null) {
      if (!/^0x[0-9a-fA-F]{1,64}$/.test(holder)) return NextResponse.json({ error: "bad holder" }, { status: 400 });
      // one claimable read per listed launch: its own, lower budget (launch-flow audit #5; the portfolio polls once a minute)
      if (!rateLimit(`sn:rewards:holder:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json(await holderRewards(holder), { headers: { "cache-control": "no-store" } });
    }
    const token = u.searchParams.get("token") ?? "";
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(token)) return NextResponse.json({ error: "bad token" }, { status: 400 });
    const account = u.searchParams.get("account") ?? undefined;
    if (account && !/^0x[0-9a-fA-F]{1,64}$/.test(account)) return NextResponse.json({ error: "bad account" }, { status: 400 });
    return NextResponse.json({ rewards: await rewardsInfo(token, account) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet rewards", e);
  }
}
