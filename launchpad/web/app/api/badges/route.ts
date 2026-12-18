import { NextResponse } from "next/server";
import { setBadge, badgeStateOf, badgeAudit, reviewQueue } from "@/lib/server/badges";
import { PLATFORM_OWNER, isSignatureShaped } from "@/lib/server/verify";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import type { BadgeKind } from "@/lib/client/badges";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// Platform badges: KYC (an identity was checked) and Vetted (our opinion of the team).
// Reads are public - a badge nobody can verify, and an audit trail nobody can read, are
// worth nothing. Writes need a fresh platform-owner signature over the exact decision.

const KINDS: BadgeKind[] = ["kyc", "vetted"];
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

// GET ?action=state&subject=0x…  -> that address's badges
// GET ?action=console            -> queue + holders + audit + owner (the admin surface)
// GET ?action=audit              -> the trail alone
export async function GET(req: Request) {
  if (!rateLimit(`badges:${callerIp(req)}`, 60)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "state";
  try {
    if (action === "state") {
      return NextResponse.json({ state: await badgeStateOf(url.searchParams.get("subject") ?? "") });
    }
    if (action === "audit") {
      return NextResponse.json({ audit: await badgeAudit(Number(url.searchParams.get("limit")) || 60) });
    }
    if (action === "console") {
      const [{ queue, holders }, audit] = await Promise.all([reviewQueue(), badgeAudit(60)]);
      return NextResponse.json({ owner: PLATFORM_OWNER, queue, holders, audit });
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("badges", e);
  }
}

// POST { action: "grant" | "revoke", badge, subject, owner, signature, issued, chain?, reason? }
export async function POST(req: Request) {
  try {
    // Signature verification is CPU work (and an ERC-1271 owner costs an eth_call) - bound it.
    if (!rateLimit(`badges:write:${callerIp(req)}`, 10)) {
      return NextResponse.json({ error: "slow down" }, { status: 429 });
    }
    const b = await readJsonCapped(req, 4096);
    const action = String(b?.action ?? "");
    if (action !== "grant" && action !== "revoke") return NextResponse.json({ error: "unknown action" }, { status: 400 });

    const badge = String(b?.badge ?? "") as BadgeKind;
    if (!KINDS.includes(badge)) return NextResponse.json({ error: "badge must be kyc or vetted" }, { status: 400 });
    if (!isAddr(b?.subject)) return NextResponse.json({ error: "bad subject address" }, { status: 400 });
    // Length-agnostic: a multisig owner signs via ERC-1271, and those blobs are not 65 bytes.
    if (!isAddr(b?.owner) || !isSignatureShaped(b?.signature)) {
      return NextResponse.json({ error: "owner signature required" }, { status: 403 });
    }
    // The chain only picks which node answers the ERC-1271 call; an EOA owner verifies the
    // same everywhere, so an absent/unknown key just means the default chain.
    const chain = typeof b?.chain === "string" && b.chain.trim() ? b.chain.trim() : undefined;

    const out = await setBadge({
      kind: badge,
      subject: b.subject,
      grant: action === "grant",
      signer: b.owner,
      signature: b.signature,
      issued: b?.issued,
      reason: typeof b?.reason === "string" ? b.reason : undefined,
      chain,
    });
    return NextResponse.json(out);
  } catch (e: any) {
    return apiFail("badges", e);
  }
}
