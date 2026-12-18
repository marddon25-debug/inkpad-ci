import { NextResponse } from "next/server";
import { setVerified, isVerified, verifiedCreators } from "@/lib/server/verify";
import { readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// GET ?creator=0x… → { verified: bool }; GET (no creator) → { verified: string[] }
export async function GET(req: Request) {
  const creator = new URL(req.url).searchParams.get("creator");
  try {
    if (creator) return NextResponse.json({ verified: await isVerified(creator) });
    return NextResponse.json({ verified: await verifiedCreators() });
  } catch {
    // The registry did not read (see lib/server/verify.ts). `{verified:false}` would be a
    // claim about a person, and a 200 would let a caller cache it. Ask again.
    return NextResponse.json({ error: "the KYC attestation registry did not answer - try again", verified: null }, { status: 503 });
  }
}

// POST { creator, verified, signature, issued } - signature (over issued too) must be from the platform owner.
export async function POST(req: Request) {
  try {
    // Signature verification is CPU work an attacker can spam - bound it per-IP.
    if (!rateLimit(`verify:${callerIp(req)}`, 10)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const { creator, verified, signature, issued } = await readJsonCapped(req, 4096);
    if (!creator || typeof verified !== "boolean" || !signature) {
      return NextResponse.json({ error: "creator, verified (bool), and signature required" }, { status: 400 });
    }
    await setVerified(String(creator), verified, signature as `0x${string}`, undefined, issued);
    return NextResponse.json({ ok: true, verified });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "verification failed" }, { status: e?.status ?? 500 });
  }
}
