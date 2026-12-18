import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { profileActivity, profileIdentity, profileMessage, setPrefs, cleanName, cleanBio } from "@/lib/server/profiles";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { isSignatureShaped, verifySignature } from "@/lib/server/verify";
import { DEFAULT_CHAIN } from "@/lib/chains";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/**
 * GET ?address=0x…&chain=…            -> identity, badges, launches (cheap)
 * GET ?address=0x…&chain=…&part=activity -> trades, and PnL ONLY if that wallet shares it
 *
 * The two parts are separate because the activity scan decodes trade logs per token, and
 * the identity block must not wait on it. Both are rate limited per IP; `activity` harder,
 * since it is the one that can cost a chain scan.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const address = (url.searchParams.get("address") ?? "").trim();
  const chain = url.searchParams.get("chain") ?? DEFAULT_CHAIN;
  const part = url.searchParams.get("part") ?? "";
  if (!isAddr(address)) return NextResponse.json({ error: "bad address" }, { status: 400 });

  const activity = part === "activity";
  const ip = callerIp(req);
  if (!rateLimit(activity ? `profile-act:${ip}` : `profile:${ip}`, activity ? 30 : 90)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }

  const t0 = Date.now();
  try {
    if (activity) {
      const a = await profileActivity(chain, address);
      return NextResponse.json({ activity: a }, { headers: { ...cdnHeaders(45, 450), "server-timing": `activity;dur=${Date.now() - t0};desc="${a.scanned} tokens"` } });
    }
    const identity = await profileIdentity(chain, address);
    return NextResponse.json({ identity }, { headers: { ...cdnHeaders(20, 200), "server-timing": `profile;dur=${Date.now() - t0}` } });
  } catch (e: any) {
    return apiFail("profile", e);
  }
}

/**
 * POST { address, name, bio, sharePnl, at, signature, chain }
 *
 * Sets a wallet's OWN profile. Authorization is a signature by that wallet over the exact
 * message in profileMessage() - which names the address, the text, the pnl choice and the
 * timestamp - so nobody can set another wallet's name, and nobody can publish another
 * wallet's PnL. Verification runs through verifySignature (ERC-1271 aware) so a smart
 * account can own a profile too.
 */
export async function POST(req: Request) {
  try {
    // Signature verification is CPU (and sometimes RPC) work an attacker can spam.
    if (!rateLimit(`profile-set:${callerIp(req)}`, 10)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const body = await readJsonCapped(req, 4096);
    const address = String(body.address ?? "").trim();
    if (!isAddr(address)) return NextResponse.json({ error: "bad address" }, { status: 400 });
    if (!isSignatureShaped(body.signature)) return NextResponse.json({ error: "signature required" }, { status: 400 });
    if (typeof body.sharePnl !== "boolean") return NextResponse.json({ error: "sharePnl (bool) required" }, { status: 400 });
    const at = Math.trunc(Number(body.at));
    if (!Number.isFinite(at)) return NextResponse.json({ error: "at (timestamp) required" }, { status: 400 });

    // Lowercase throughout: profileMessage checksums the address itself, and a mixed-case
    // input whose checksum is wrong would THROW inside getAddress (a 500 where a 400 belongs).
    const lc = address.toLowerCase();
    // Build the message from the CLEANED values - exactly what the wallet was shown.
    const name = cleanName(body.name);
    const bio = cleanBio(body.bio);
    const message = profileMessage({ address: lc, name, bio, sharePnl: body.sharePnl, at });
    const ok = await verifySignature(lc, message, body.signature, String(body.chain ?? "") || null);
    if (!ok) return NextResponse.json({ error: "signature is not from this wallet" }, { status: 403 });

    const prefs = await setPrefs({ address: lc, name, bio, sharePnl: body.sharePnl, at });
    return NextResponse.json({ ok: true, prefs });
  } catch (e: any) {
    return apiFail("profile save", e);
  }
}
