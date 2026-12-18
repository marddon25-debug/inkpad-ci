import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { CHAINS } from "@/lib/chains";
import { feedStatus } from "@/lib/server/read";
import { allTokenInfoWithStatus, buildTokenList, tokenInfoList, tokenProblems, uniStockListTokens, validateTokenList, type TokenInfo } from "@/lib/server/tokenInfo";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

/**
 * The launchpad's tokens as a Uniswap Token List (uniswap.org/tokenlist.schema.json) -
 * the format wallets, routers and several aggregators' import flows already understand.
 *
 * GET /api/tokenlist                    every chain
 * GET /api/tokenlist?chain=base         one chain
 * GET /api/tokenlist?mainnet=1          mainnet chains only
 *
 * A list a validator rejects is worse than no list at all, so the assembled list is run
 * through validateTokenList() before it is served: anything that fails is dropped and the
 * count is reported in a header rather than shipped as a broken entry.
 */
const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-max-age": "86400",
};

const CACHE = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET(req: Request) {
  if (!rateLimit(`tokenlist:${callerIp(req)}`, 90, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429, headers: CORS });
  }
  const u = new URL(req.url);
  const chain = (u.searchParams.get("chain") ?? "").trim();
  const mainnetOnly = u.searchParams.get("mainnet") === "1";

  if (chain && chain !== "all" && !CHAINS.some((c) => c.key === chain)) {
    return NextResponse.json({ error: "unknown chain" }, { status: 400, headers: CORS });
  }

  try {
    const one = chain && chain !== "all";
    const { tokens: all, missed } = one ? { tokens: await tokenInfoList(chain), missed: [] as string[] } : await allTokenInfoWithStatus();
    const infos: TokenInfo[] = mainnetOnly ? all.filter((t) => t.mainnet) : all;

    // UniPad's Uni stocks (live on Arc mainnet) ride along on the Arc / all / mainnet lists.
    const arcCfg = CHAINS.find((c) => c.key === "arc-mainnet");
    const stocks = !one ? uniStockListTokens() : chain === "arc-mainnet" && arcCfg ? uniStockListTokens(arcCfg.chainId) : [];
    const list = buildTokenList(infos, stocks);
    // Should be unreachable - buildTokenList sanitises every field - so a failure here is a
    // real defect: log it, drop only the offending entries, and serve a list that validates.
    const before = list.tokens.length;
    list.tokens = list.tokens.filter((t) => {
      const problems = tokenProblems(t);
      if (problems.length) console.error(`[tokenlist] dropped ${t.chainId}/${t.address}:`, problems.join("; "));
      return problems.length === 0;
    });
    const dropped = before - list.tokens.length;
    // Never claim a list validates when it does not. The one case that reaches here in
    // normal operation is an empty list (the schema requires at least one token, e.g.
    // ?mainnet=1 before any mainnet launch): the URL stays stable and answers 200, but it
    // says plainly that this is not an importable list.
    const listProblems = validateTokenList(list);

    // A CHAIN THAT ANSWERED "NO TOKENS" IS NOT A CHAIN THAT ERRORED, and `missed` only
    // carries the ones that errored or ran out of budget. When the pad names nine launches
    // and every one of their reads is refused, the scan returns an empty list, this route
    // publishes `x-tokenlist-count: 0`, and the one header that exists to say the list is
    // short stays silent - the failure mode BLOCKER 7-2 produced from a single rate-limit
    // window. `feedStatus` reports what the last scan enumerated against what it served, so
    // "short" is measured rather than inferred from an exception that never happened.
    const asked = one ? CHAINS.filter((c) => c.key === chain) : CHAINS;
    const short = asked
      .filter((c) => (mainnetOnly ? c.mainnet === true : true))
      .filter((c) => {
        const s = feedStatus(c.key);
        return !!s && s.served < s.known;
      })
      .map((c) => c.key);
    const partial = [...new Set([...missed, ...short])];

    return NextResponse.json(list, {
      headers: {
        ...CORS,
        "cache-control": CACHE,
        "content-type": "application/json; charset=utf-8",
        "x-tokenlist-count": String(list.tokens.length),
        "x-tokenlist-valid": listProblems.length ? "0" : "1",
        // printable ASCII only - a header value cannot carry control characters
        ...(listProblems.length ? { "x-tokenlist-invalid": listProblems[0].replace(/[^\x20-\x7e]/g, " ").slice(0, 120) } : {}),
        ...(dropped ? { "x-tokenlist-dropped": String(dropped) } : {}),
        // The version is derived from the content, so a chain that could not be read makes
        // `minor` (the token count) go DOWN. Say so, rather than let a consumer read that
        // as tokens having been removed. Covers both ways a chain comes up short: it threw
        // or timed out (`missed`), or it answered with fewer launches than it has (`short`).
        ...(partial.length ? { "x-tokenlist-partial": partial.join(",") } : {}),
      },
    });
  } catch (e: any) {
    const res = apiFail("tokenlist", e);
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  }
}
