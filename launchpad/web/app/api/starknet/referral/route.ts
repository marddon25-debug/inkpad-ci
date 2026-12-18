import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { bindTrader, markPaidFromTx, ownerOwed, raceView, recordTrade, referrerPayoutOf, referrerView, setPayout } from "@/lib/server/starknet/referrals";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// STARKNET REFERRALS (lib/starknet/referral.ts, lib/server/starknet/referrals.ts).
// GET  ?code=<EVM address | Starknet felt> -> that referrer's payout address and earnings
// GET  ?trader=0x..                        -> the trader's referrer's payout account (the bundle pays it in-transaction)
// GET  ?owed=1                             -> what is owed, per payout account, and the transfers that pay it (owner panel)
// GET  ?race=1[&me=<code>]                 -> the weekly referral race: this week's board, your standing, last week's winners
// POST { action: "payout", referrer, payout, at, sig } -> an EVM referrer links its Starknet payout account
// POST { action: "bind", trader, referrer, sig }      -> a Starknet trader joins through a referrer (SNIP-12)
// POST { action: "record", trader, txHash }           -> credit 20% of the platform fee that trade's receipt shows
// POST { action: "paid", txHash }                     -> mark payouts from the owner's payout transaction
const no = { "cache-control": "no-store" };

export async function GET(req: Request) {
  if (!rateLimit(`sn:ref:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    if (u.searchParams.has("race")) return NextResponse.json(await raceView(u.searchParams.get("me") ?? undefined), { headers: no });
    if (u.searchParams.has("code")) return NextResponse.json({ referrer: await referrerView(u.searchParams.get("code")) }, { headers: no });
    if (u.searchParams.has("trader")) return NextResponse.json(await referrerPayoutOf(u.searchParams.get("trader")), { headers: no });
    if (u.searchParams.has("owed")) {
      // payout accounts and amounts only: which referral code owns an account is not published
      const o = await ownerOwed();
      return NextResponse.json({ rows: o.rows.map(({ payout, owed }) => ({ payout, owed })), calls: o.calls }, { headers: no });
    }
    return NextResponse.json({ error: "code, trader or owed" }, { status: 400 });
  } catch (e) {
    return apiFail("starknet referral", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:ref:post:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const b = ((await readJsonCapped(req, 8192)) ?? {}) as Record<string, unknown>;
    switch (b.action) {
      case "payout": return NextResponse.json(await setPayout({ referrer: b.referrer, payout: b.payout, at: b.at, sig: b.sig }), { headers: no });
      case "bind": return NextResponse.json(await bindTrader({ trader: b.trader, referrer: b.referrer, sig: b.sig }), { headers: no });
      case "record": return NextResponse.json(await recordTrade({ trader: b.trader, txHash: b.txHash }), { headers: no });
      case "paid": return NextResponse.json(await markPaidFromTx(b.txHash), { headers: no });
      default: return NextResponse.json({ error: "action: payout | bind | record | paid" }, { status: 400 });
    }
  } catch (e) {
    return apiFail("starknet referral", e);
  }
}
