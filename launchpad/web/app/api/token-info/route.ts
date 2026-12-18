import { NextResponse } from "next/server";
import { swr } from "@/lib/server/swr";
import { kickArcAttribution } from "@/lib/server/referralAttribution";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { CHAINS } from "@/lib/chains";
import { isMoveChain } from "@/lib/server/moveRead";
import { allTokenInfoWithStatus, tokenInfoAnyChain, tokenInfoFor, tokenInfoList, type TokenInfo } from "@/lib/server/tokenInfo";
import { reportFor } from "@/lib/server/indexability";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

/**
 * Public token metadata for crawlers.
 *
 * GET /api/token-info                          every token on every chain
 * GET /api/token-info?chain=base-sepolia       one chain
 * GET /api/token-info?address=0x..             one token, chain auto-detected
 * GET /api/token-info?chain=..&address=0x..    one token
 * GET /api/token-info?...&indexability=1       + the creator-facing report
 *
 * Deliberately unauthenticated with wide-open CORS: an aggregator's crawler reads this
 * from its own origin, and every field in it is already public on-chain data. That is the
 * entire point of the endpoint - gating it would defeat it.
 */
const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-max-age": "86400",
};

// Machines poll this. Serve from the CDN and let it revalidate behind the request.
const CACHE = "public, max-age=30, s-maxage=60, stale-while-revalidate=600";

const headers = (extra: Record<string, string> = {}) => ({ ...CORS, "cache-control": CACHE, ...extra });

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET(req: Request) {
  if (!rateLimit(`token-info:${callerIp(req)}`, 60, 60_000)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: CORS });
  }
  const u = new URL(req.url);
  const chain = (u.searchParams.get("chain") ?? "").trim();
  const address = (u.searchParams.get("address") ?? "").trim();
  // Nudge the Arc trade/launch referral attribution forward on launchpad traffic (throttled,
  // fire-and-forget) so buyer/deployer referrals stay credited without a cron.
  if (chain === "arc-mainnet") kickArcAttribution();
  const wantReport = u.searchParams.get("indexability") === "1";
  const t0 = Date.now();

  // Move tokens (Sui/Aptos) aren't EVM/aggregator-indexed, and their 0x+64 ids would fail the
  // EVM address check below - answer empty so the indexability panel just shows nothing.
  if (chain && isMoveChain(chain)) return NextResponse.json({ token: null }, { headers: CORS });

  // Deliberately not viem's isAddress: that enforces EIP-55 checksum case, and a crawler
  // asking with a lowercase address is asking a perfectly valid question.
  if (address && !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: "bad address" }, { status: 400, headers: CORS });
  }
  if (chain && chain !== "all" && !CHAINS.some((c) => c.key === chain)) {
    return NextResponse.json({ error: "unknown chain" }, { status: 400, headers: CORS });
  }

  try {
    if (address) {
      // Memoized per token (fresh 15 s, stale up to 5 min while one refresh runs).
      const token = await swr(`tinfo:${chain || "all"}:${address.toLowerCase()}`, 15_000, 300_000, () => (chain && chain !== "all" ? tokenInfoFor(chain, address) : tokenInfoAnyChain(address)));
      if (!token) return NextResponse.json({ error: "not found" }, { status: 404, headers: CORS });
      const body: { token: TokenInfo; indexability?: ReturnType<typeof reportFor> } = { token };
      if (wantReport) body.indexability = reportFor(token);
      return NextResponse.json(body, { headers: headers({ "server-timing": `tokenInfo;dur=${Date.now() - t0}` }) });
    }

    const one = chain && chain !== "all";
    const { tokens, missed } = one ? { tokens: await tokenInfoList(chain), missed: [] as string[] } : await allTokenInfoWithStatus();
    // `partial` is the honest signal a consumer needs: a chain that could not be read is
    // not the same as a chain whose tokens are gone.
    return NextResponse.json(
      { tokens, count: tokens.length, partial: missed.length > 0, ...(missed.length ? { unavailableChains: missed } : {}) },
      {
        headers: headers({
          "server-timing": `tokenInfo;dur=${Date.now() - t0};desc="${tokens.length} tokens"`,
          ...(missed.length ? { "x-partial-chains": missed.join(",") } : {}),
        }),
      },
    );
  } catch (e: any) {
    // apiFail owns the status/logging policy; a crawler still needs the CORS headers on it
    // or the failure surfaces in its console as an opaque network error.
    const res = apiFail("token-info", e, { tokens: [] });
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  }
}
