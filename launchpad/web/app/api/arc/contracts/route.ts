import { NextResponse } from "next/server";
import { getArcContracts, setArcContract } from "@/lib/server/arcContracts";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { PLATFORM_FEE_OWNER } from "@/lib/platformFees";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// The owner-deployed Arc contract registry: GET the current ArcBundleBuyRouter address (so the app
// knows whether the one-tx atomic bundle is live), POST to register a freshly-deployed one (owner
// signature required). Deploy happens in the browser from /owner; this only records the address.

export async function GET() {
  try {
    return NextResponse.json({ ...(await getArcContracts()), owner: PLATFORM_FEE_OWNER }, { headers: { "Cache-Control": "no-store" } });
  } catch (e: any) {
    return apiFail("arc-contracts", e);
  }
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`arc-contracts:${callerIp(req)}`, 10)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const { kind, address, at, signature } = await readJsonCapped(req, 4096);
    if (address == null || at == null || !signature) {
      return NextResponse.json({ error: "address, at and signature are required" }, { status: 400 });
    }
    const registered = await setArcContract({ kind, address, at: Number(at), signature });
    return NextResponse.json({ ok: true, kind: kind ?? "arc-bundle-router", address: registered, ...(await getArcContracts()) });
  } catch (e: any) {
    const status = typeof e?.status === "number" ? e.status : 500;
    return NextResponse.json({ error: e?.message ?? "could not register the address" }, { status });
  }
}
