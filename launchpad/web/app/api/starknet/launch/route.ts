import { NextResponse } from "next/server";
import { feeWalletCall, planLaunch } from "@/lib/server/starknet/launch";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST { creator, name, symbol, supply, poolPct, quote: "STRK"|"USDC", startMcapUsd, devBuy? }
// -> the launch's calls (for the creator's wallet) and a dry run on mainnet state. Nothing is sent.
// POST { action: "feeWallet", txHash, feeWallet } -> after a fee-locker launch landed: the set_creator call for its
// marketing wallet, with the launch id read from that receipt ({ pending: true } until it lands).
/** Launch plans per minute per caller (the feeWallet follow-up keeps the route's 30). */
const PLAN_PER_MIN = 10;

export async function POST(req: Request) {
  if (!rateLimit(`sn:launch:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    // (up to 200 allocation wallets: ~20 KB)
    const body = await readJsonCapped(req, 65_536);
    if (body?.action === "feeWallet") return NextResponse.json(await feeWalletCall(body), { headers: { "cache-control": "no-store" } });
    // A plan costs ~8 chain reads and a dry run: its own, tighter budget (launch-flow audit #2). The form plans once
    // per preview and again after 45 s, so 10 a minute is plenty for a person.
    if (!rateLimit(`sn:launch:plan:${callerIp(req)}`, PLAN_PER_MIN, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
    return NextResponse.json(await planLaunch(body ?? {}), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet launch", e);
  }
}
