import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { loadPlatformSettings, applyPlatformSettings, setPlatformSetting } from "@/lib/server/platformSettings";
import { PLATFORM_FEE_OWNER, PLATFORM_FEE_MIN_BPS, PLATFORM_FEE_MAX_BPS, platformFeeDefaults } from "@/lib/platformFees";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and nothing
// else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this route makes in
// the on-disk Data Cache. This directive turns that off for the whole request.
export const fetchCache = "force-no-store";

// THE PLATFORM OWNER'S WEB-CONTROLLED FEES.
//
//   GET  → { settings, defaults, owner, minBps, maxBps, read }   (uncached; the live values)
//   POST { key, bps, at, signature }  → { ok, settings }         (owner-signed write)
//
// The GET is the dashboard's read and is left public (these are the platform's own posted fee
// rates - the app fee is already public via /api/fee-model?app=1). The WRITE is the security
// boundary: it is gated server-side by a signature from the platform-owner wallet and fails
// closed (a non-owner signature is a 403).

async function getUncached(req: Request) {
  try {
    // Reading also re-applies the live bindings so the server reflects the latest value.
    const s = await applyPlatformSettings();
    return NextResponse.json({
      settings: { appSwapFeeBps: s.appSwapFeeBps, bundleFeeBps: s.bundleFeeBps },
      defaults: platformFeeDefaults(),
      owner: PLATFORM_FEE_OWNER,
      minBps: PLATFORM_FEE_MIN_BPS,
      maxBps: PLATFORM_FEE_MAX_BPS,
      read: s.read,
    });
  } catch (e) {
    // The store did not answer. loadPlatformSettings already fails closed, so this is only a hard
    // error; surface it rather than claiming a fee.
    try {
      const s = await loadPlatformSettings();
      return NextResponse.json({
        settings: { appSwapFeeBps: s.appSwapFeeBps, bundleFeeBps: s.bundleFeeBps },
        defaults: platformFeeDefaults(),
        owner: PLATFORM_FEE_OWNER,
        minBps: PLATFORM_FEE_MIN_BPS,
        maxBps: PLATFORM_FEE_MAX_BPS,
        read: false,
      });
    } catch {
      return apiFail("platform settings", e);
    }
  }
}

export async function POST(req: Request) {
  try {
    // Signature verification is CPU work an attacker can spam - bound it per IP.
    if (!rateLimit(`platform-settings:${callerIp(req)}`, 10)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const { key, bps, at, signature } = await readJsonCapped(req, 4096);
    if (key == null || bps == null || at == null || !signature) {
      return NextResponse.json({ error: "key, bps, at and signature are required" }, { status: 400 });
    }
    const settings = await setPlatformSetting({ key, bps: Number(bps), at: Number(at), signature });
    return NextResponse.json({ ok: true, settings });
  } catch (e: any) {
    // setPlatformSetting attaches a status (400 bad input, 403 not the owner). Preserve it.
    const status = typeof e?.status === "number" ? e.status : 500;
    return NextResponse.json({ error: e?.message ?? "could not update the fee" }, { status });
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 10000, 60000, (r) => getUncached(r));
}
