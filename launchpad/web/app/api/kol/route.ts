import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { browse, reviewConsole, mine, applyAsKol, reviewApplication, createCampaign, campaignAct } from "@/lib/server/kol";
import { PLATFORM_OWNER, isSignatureShaped } from "@/lib/server/verify";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import type { CampaignAction, KolReviewAction } from "@/lib/client/kol";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// KOL desk: applications, the review gate, and paid-promotion campaigns.
// Reads are public - a directory of "approved" creators that nobody can inspect is worth
// nothing. Every write carries a signature over the exact decision (lib/server/kol.ts).

const REVIEW: KolReviewAction[] = ["schedule", "call-held", "approve", "reject"];
const ACTS: CampaignAction[] = ["fund", "golive", "delivered", "cancel"];
const sig = (v: unknown) => (isSignatureShaped(v) ? v : null);

// GET ?action=browse&chain=…  -> approved KOLs + campaigns (the public directory)
//     ?action=console         -> every application + campaign (the reviewer surface)
//     ?action=mine&wallet=0x… -> one wallet's application + its campaigns
export async function GET(req: Request) {
  if (!rateLimit(`kol:${callerIp(req)}`, 60)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "browse";
  try {
    if (action === "browse") {
      return NextResponse.json({ owner: PLATFORM_OWNER, ...(await browse(url.searchParams.get("chain") ?? "")) }, { headers: cdnHeaders(60, 600) });
    }
    if (action === "console") return NextResponse.json({ owner: PLATFORM_OWNER, ...(await reviewConsole()) });
    if (action === "mine") return NextResponse.json({ owner: PLATFORM_OWNER, ...(await mine(url.searchParams.get("wallet") ?? "")) });
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("kol", e);
  }
}

export async function POST(req: Request) {
  try {
    // Every branch below verifies a signature (CPU, plus an eth_call for a smart account).
    // Roomy enough for a reviewer working through a queue (three signed steps per applicant),
    // tight enough that the verification path cannot be used as a CPU pump.
    if (!rateLimit(`kol:write:${callerIp(req)}`, 30)) return NextResponse.json({ error: "slow down" }, { status: 429 });
    const b = await readJsonCapped(req, 8192);
    const action = String(b?.action ?? "");
    const signature = sig(b?.signature);
    if (!signature) return NextResponse.json({ error: "signature required" }, { status: 403 });
    // Only picks which node answers an ERC-1271 call; an EOA verifies the same everywhere.
    const chain = typeof b?.chain === "string" && b.chain.trim() ? b.chain.trim() : undefined;

    if (action === "apply") {
      const application = await applyAsKol(
        {
          wallet: String(b?.wallet ?? ""),
          handle: String(b?.handle ?? ""),
          profileUrl: String(b?.profileUrl ?? ""),
          reach: Number(b?.reach ?? 0),
          past: String(b?.past ?? ""),
          rateUsd: Number(b?.rateUsd ?? 0),
          payout: String(b?.payout ?? ""),
          chain: chain ?? "",
        },
        signature,
      );
      return NextResponse.json({ application });
    }

    if (action === "review") {
      const review = String(b?.review ?? "") as KolReviewAction;
      if (!REVIEW.includes(review)) return NextResponse.json({ error: "unknown review action" }, { status: 400 });
      const application = await reviewApplication({
        id: String(b?.id ?? ""),
        action: review,
        signer: String(b?.owner ?? ""),
        signature,
        slotAt: Number(b?.slotAt ?? 0),
        url: typeof b?.url === "string" ? b.url : undefined,
        note: typeof b?.note === "string" ? b.note : undefined,
        chain,
      });
      return NextResponse.json({ application });
    }

    if (action === "campaign.create") {
      const campaign = await createCampaign(
        {
          chain: chain ?? "",
          project: String(b?.project ?? ""),
          token: String(b?.token ?? ""),
          symbol: String(b?.symbol ?? ""),
          kols: Array.isArray(b?.kols) ? b.kols.map((k: unknown) => String(k)) : [],
          budgetUsd: Number(b?.budgetUsd ?? 0),
          deliverables: String(b?.deliverables ?? ""),
          startAt: Number(b?.startAt ?? 0),
          endAt: Number(b?.endAt ?? 0),
        },
        signature,
      );
      return NextResponse.json({ campaign });
    }

    if (action === "campaign.act") {
      const act = String(b?.act ?? "") as CampaignAction;
      if (!ACTS.includes(act)) return NextResponse.json({ error: "unknown campaign action" }, { status: 400 });
      const campaign = await campaignAct({
        id: String(b?.id ?? ""),
        action: act,
        signer: String(b?.signer ?? ""),
        signature,
        detail: typeof b?.detail === "string" ? b.detail : undefined,
        chain,
      });
      return NextResponse.json({ campaign });
    }

    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("kol", e);
  }
}
