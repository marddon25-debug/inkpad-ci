import { NextResponse } from "next/server";
import { claimOwnerDecision, decisionIssued } from "@/lib/server/ownerDecision";
import { listPayments, reviewPayment, paymentStatusOf } from "@/lib/server/kycPayments";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
// One owner definition for the whole app (env-overridable, ERC-1271-aware verification),
// so the review half and the attestation half can never drift apart.
import { PLATFORM_OWNER, isSignatureShaped, verifySignature } from "@/lib/server/verify";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// RETIRED 2026-10-16: the creator-level $199 KYC fee. KYC is now applied for per token, $299,
// through /api/kyc (lib/server/kycApplications.ts). This route stays READ-ONLY for the records
// already paid: their status, the owner's list, and the owner's review of an application that
// was paid before the switch. Nothing here quotes or accepts a new payment.
const RETIRED = {
  error: "The creator-level KYC fee is retired. Apply for KYC per token from the token's page (POST /api/kyc). Past applications are still readable here.",
};

/** Canonical message the owner signs to review an application. Binds BOTH the id and the
 *  decision, so a captured signature cannot be replayed to flip a rejection into an approval. */
const reviewMessage = (id: string, status: string, issued: number) => `0xvault.fun kyc review\nid: ${id}\nstatus: ${status}\nissued: ${issued}`;

// GET ?action=status&creator=  -> that creator's latest (legacy) application status
// GET ?action=list[&status=]   -> the legacy applications (the owner's badge console)
// GET ?action=quote            -> 410: retired
export async function GET(req: Request) {
  if (!rateLimit(`kycfee:${callerIp(req)}`, 60)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "status";
  try {
    if (action === "quote") return NextResponse.json(RETIRED, { status: 410 });
    if (action === "status") {
      return NextResponse.json({ status: await paymentStatusOf(url.searchParams.get("creator") ?? "") });
    }
    if (action === "list") {
      const s = url.searchParams.get("status");
      return NextResponse.json({ payments: await listPayments(s === "paid" || s === "approved" || s === "rejected" ? s : undefined) });
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("kyc-fee", e);
  }
}

// POST { action: "review", … } (owner, past records) | { action: "submit" } -> 410: retired
export async function POST(req: Request) {
  try {
    const b = await readJsonCapped(req, 4096);
    const action = String(b?.action ?? "");

    if (action === "submit") return NextResponse.json(RETIRED, { status: 410 });

    if (action === "review") {
      if (!rateLimit(`kycfee:review:${callerIp(req)}`, 30)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      const id = String(b.id ?? "");
      const status = String(b.status ?? "");
      if (status !== "approved" && status !== "rejected") {
        return NextResponse.json({ error: "status must be approved or rejected" }, { status: 400 });
      }
      const signer = String(b.owner ?? "");
      // Length-agnostic on purpose: a multisig owner signs via ERC-1271 (or ERC-6492 while
      // still counterfactual), and those blobs are not 65 bytes.
      if (!/^0x[0-9a-fA-F]{40}$/.test(signer) || !isSignatureShaped(b.signature)) {
        return NextResponse.json({ error: "owner signature required" }, { status: 403 });
      }
      if (signer.toLowerCase() !== PLATFORM_OWNER.toLowerCase()) {
        return NextResponse.json({ error: "not the platform owner" }, { status: 403 });
      }
      const chain = typeof b.chain === "string" && b.chain.trim() ? b.chain.trim() : undefined;
      const issued = decisionIssued(b.issued);
      const ok = await verifySignature(signer, reviewMessage(id, status, issued), b.signature, chain);
      if (!ok) return NextResponse.json({ error: "signature is not from the platform owner" }, { status: 403 });
      await claimOwnerDecision("kyc-review", id, issued);

      return NextResponse.json({ payment: await reviewPayment(id, status, b.note) });
    }

    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("kyc-fee", e);
  }
}
