import { NextResponse } from "next/server";
import { checkVerified, launchpadTokenState, lastOutcome, verifyToken } from "@/lib/server/verifyContract";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * Both verbs reach out to Sourcify on our behalf, so both are gated to tokens THIS
 * launchpad created - otherwise the route is a free proxy into Sourcify's queue.
 */
async function gate(chain: string, address: string): Promise<void> {
  if (!ADDR.test(address)) throw Object.assign(new Error("a valid token address is required"), { status: 400 });
  // Three answers, not two - see launchpadTokenState. The gate stays shut either way, but
  // only a chain that ANSWERED can justify telling a creator their token was not launched
  // here; a refused eth_call says so instead of denying the launch exists.
  const state = await launchpadTokenState(chain, address);
  if (state === "no") throw Object.assign(new Error("that address is not a token launched here"), { status: 404 });
  if (state === "unread") {
    throw Object.assign(new Error("could not reach the chain to check this token - try again in a moment"), { status: 503, expose: true });
  }
}

/** `apiFail`, plus the one 5xx whose message is ours to publish. It carries no infra detail -
 *  only the fact that a chain read did not come back - so genericising it would replace a
 *  true, actionable sentence with a blank one. Everything else still goes through unchanged. */
function fail(scope: string, e: any, extra: Record<string, unknown> = {}) {
  if (e?.status === 503 && e?.expose) {
    return NextResponse.json({ error: String(e.message), ...extra }, { status: 503, headers: { "retry-after": "5" } });
  }
  return apiFail(scope, e, extra);
}

// GET ?chain=&address= → current Sourcify status (+ our last submission outcome)
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const chain = q.get("chain") ?? "";
  const address = q.get("address") ?? "";
  try {
    if (!rateLimit(`verify-contract-get:${callerIp(req)}`, 30)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    await gate(chain, address);
    const [check, last] = await Promise.all([checkVerified(chain, address), lastOutcome(chain, address)]);
    return NextResponse.json({ chain, address, ...check, last });
  } catch (e: any) {
    return fail("verify status", e, { verified: false, available: false });
  }
}

// POST { chain, address } → submit the sources to Sourcify
export async function POST(req: Request) {
  try {
    // A submission makes Sourcify recompile the contract - much dearer than a lookup.
    if (!rateLimit(`verify-contract:${callerIp(req)}`, 5)) {
      return NextResponse.json({ error: "Too many verification requests - try again in a minute." }, { status: 429 });
    }
    const { chain, address } = await readJsonCapped(req, 1024);
    await gate(String(chain ?? ""), String(address ?? ""));
    const res = await verifyToken(String(chain), String(address));
    return NextResponse.json(res);
  } catch (e: any) {
    return fail("verify contract", e);
  }
}
