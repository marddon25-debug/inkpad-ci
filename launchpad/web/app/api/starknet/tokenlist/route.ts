import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { tokenListForRequest } from "@/lib/server/starknet/tokenList";

// GET -> STARKPad's public token list (Uniswap token-list layout, Starknet mainnet): every STARKPad launch + $STARKPAD,
// for aggregators and wallets (AVNU, Xverse, Ready, Braavos). Live: https://starkpad.fun/launchpad/api/starknet/tokenlist.
// Served from the list lib/server/starknet/tokenList.ts builds in the background (at most every 5 min per server): a
// request never reads the chain itself. Any site may read it (CORS *); CDNs and readers may keep it a few minutes.
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "Content-Type", "access-control-max-age": "86400" };
/** Requests per caller per minute (lib/server/comments.ts rateLimit; the CDN answers most repeats before this). */
const RATE_PER_MIN = 60;

const fail = (status: number, error: string, retryAfter: number) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": String(retryAfter) } });

export async function GET(req: Request) {
  if (!rateLimit(`sn:tokenlist:${callerIp(req)}`, RATE_PER_MIN, 60_000)) return fail(429, "Too many requests.", 60);
  try {
    const got = await tokenListForRequest();
    if (!got) return fail(503, "The token list is being built - try again shortly.", 30);
    return new Response(got.body, {
      status: 200,
      headers: {
        ...CORS,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return fail(503, "The token list is unavailable - try again shortly.", 30);
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
