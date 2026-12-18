import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { swapFeeBps } from "@/lib/server/starknet/fees";
import { holderStatus } from "@/lib/server/starknet/holder";
import { holderKey, holderPreviewHours, vetVisible } from "@/lib/starknet/holder";

// $STARKPAD holder tier (lib/starknet/holder.ts).
//
// GET ?address=<starknet account>              -> { address, holder, thresholdRaw, minBps, normalBps, holderBps, bps }
//      Public: a balance is public chain state. Display only: every fee is decided again by the
//      planners for the account that signs (the calls' sender), never from this answer.
// GET ?address=<acct>&preview=1  (x-sn-cond-auth: the wallet's own signature, as for orders)
//      -> { preview: [{ token, note, at }] } vet marks still inside the holder-only early window.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const noStore = { "cache-control": "no-store" };

export async function GET(req: Request) {
  if (!rateLimit(`sn:holder:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams;
    const address = holderKey(q.get("address") ?? "");
    if (!address) return NextResponse.json({ error: "a Starknet address" }, { status: 400 });
    const status = await holderStatus(address, swapFeeBps());
    if (q.get("preview") !== "1") return NextResponse.json(status, { headers: noStore });
    // The early vetted preview is a perk of the wallet itself: prove it with its signature.
    const { snConditionAuthorized } = await import("@/lib/server/starknet/conditions");
    if (!(await snConditionAuthorized(req, address))) return NextResponse.json({ error: "Sign with your Starknet wallet to see the holder preview." }, { status: 401 });
    if (!status.holder) return NextResponse.json({ error: "holders only" }, { status: 403 });
    const { kvRead } = await import("@/lib/server/kv");
    const { VET_KEY } = await import("@/lib/server/starknet/vetting");
    const got = await kvRead<Record<string, { vetted?: boolean; note?: string; at?: number; since?: number }>>(VET_KEY, {});
    const hours = holderPreviewHours(process.env.STARKPAD_HOLDER_PREVIEW_HOURS);
    const now = Date.now();
    const preview = Object.entries(got.read ? got.v ?? {} : {})
      // (the first vetting time: a note edit doesn't restart the window; lib/server/starknet/vetting.ts vetSince)
      .filter(([, e]) => e?.vetted && !vetVisible(e.since ?? e.at, false, now, hours))
      .map(([token, e]) => ({ token, note: String(e.note ?? ""), at: Number(e.since ?? e.at) }))
      .sort((a, b) => b.at - a.at);
    return NextResponse.json({ ...status, preview, previewHours: hours, read: got.read }, { headers: noStore });
  } catch (e) {
    return apiFail("starknet/holder", e);
  }
}
