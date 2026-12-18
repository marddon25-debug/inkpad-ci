import { NextResponse } from "next/server";
import { runPreflight, setAttestation, preflightTargets, ATTESTATION_IDS } from "@/lib/server/preflight";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// Deploy preflight. GET runs every check live; POST records an owner-signed operator
// attestation. Read-only against the chain - it never signs or sends anything.
//
// Deliberately NOT owner-gated for reads: the checks are all public facts (is KV
// provisioned, is the platform owner a contract, does the RPC serve archive state), and a
// gate would mean the one person who most needs to see a red light - anyone reviewing
// whether this is safe to use - cannot. The WRITE is signature-gated.

// GET ?chain=base-mainnet   → the full report
// GET (no chain)            → the list of targets you can ask about
export async function GET(req: Request) {
  try {
    const chain = new URL(req.url).searchParams.get("chain");
    if (!chain) return NextResponse.json({ targets: preflightTargets(), attestations: ATTESTATION_IDS });
    // The report fans out to ~8 RPC calls behind a short SWR cache; still bound it per IP.
    if (!rateLimit(`preflight:${callerIp(req)}`, 30)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    return NextResponse.json(await runPreflight(chain));
  } catch (e: any) {
    return apiFail("preflight", e);
  }
}

// POST { chain, id, value, seq, note?, signature } - signature must be from the platform owner.
export async function POST(req: Request) {
  try {
    if (!rateLimit(`preflight-attest:${callerIp(req)}`, 10)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const { chain, id, value, seq, note, signature } = await readJsonCapped(req, 4096);
    if (!chain || !id || typeof value !== "boolean" || !signature) {
      return NextResponse.json({ error: "chain, id, value (bool) and signature are required" }, { status: 400 });
    }
    const rec = await setAttestation({
      chain: String(chain),
      id: String(id),
      value,
      seq: Number(seq),
      note: note == null ? undefined : String(note),
      signature: signature as `0x${string}`,
    });
    return NextResponse.json({ ok: true, attestation: rec });
  } catch (e: any) {
    return apiFail("preflight attestation", e);
  }
}
