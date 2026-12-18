import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { tokenScan } from "@/lib/server/scanner";
import { launchpadTokenState } from "@/lib/server/verifyContract";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * GET ?chain=&address= - the full risk scan for one launched token.
 *
 * Gated to tokens THIS launchpad created, same as /api/verify-contract: the scan spends a
 * Sourcify lookup, a full-history log scan and up to a dozen Blockscout calls, so leaving
 * it open to any address on earth would make it a free amplifier.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const chain = q.get("chain") ?? "";
  const address = q.get("address") ?? "";
  const t0 = Date.now();
  try {
    if (!rateLimit(`scan:${callerIp(req)}`, 30)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    if (!ADDR.test(address)) return NextResponse.json({ error: "a valid token address is required" }, { status: 400 });
    // THE GATE HAS THREE ANSWERS. Only "no" - getLaunch answered, there is no launch - may
    // become the 404 sentence; a gate that could not read the chain says so and stays shut.
    // Publishing "not a token launched here" off our own refused eth_call told the owner of
    // a live launch that their token does not exist. See launchpadTokenState.
    const gate = await launchpadTokenState(chain, address);
    if (gate === "no") {
      return NextResponse.json({ error: "that address is not a token launched here" }, { status: 404 });
    }
    if (gate === "unread") {
      return NextResponse.json(
        { error: "could not reach the chain to check this token - try again in a moment" },
        { status: 503, headers: { "retry-after": "5" } },
      );
    }
    const report = await tokenScan(chain, address);
    return NextResponse.json({ report }, { headers: { ...cdnHeaders(60, 600), "server-timing": `scan;dur=${Date.now() - t0}` } });
  } catch (e: any) {
    // `tokenScan` raises the same distinction one layer in (TokenLookup): the gate passed, so
    // this address IS a launch, and its reads failing is never a 404. apiFail genericises
    // 5xx to keep infra detail out of responses, which is right - this one message is ours
    // and says nothing but "a read failed", so it goes out as written.
    if (e?.status === 503 && e?.expose) {
      return NextResponse.json({ error: String(e.message) }, { status: 503, headers: { "retry-after": "5" } });
    }
    return apiFail("scan", e);
  }
}
