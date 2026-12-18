import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { starknetTokenMeta } from "@/lib/server/starknet/listingMeta";

// GET /api/starknet/token-meta/{address} -> one STARKPad launch's public metadata (name, symbol, decimals, stable logo
// URL, description, links, launch type, pool / pad, explorer links) plus `ready` / `missing`: whether it is ready to
// submit to listing sites and what is missing (lib/starknet/listingMeta.ts). From the same built copy as the token list
// (/api/starknet/tokenlist): no chain read per request. 404 = not a STARKPad token; 400 = not an address. Any site may
// read it (CORS *, GET only); no user data, no secrets.
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "Content-Type", "access-control-max-age": "86400" };
const RATE_PER_MIN = 120;
const JSON_TYPE = "application/json; charset=utf-8";

const fail = (status: number, error: string, cache: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...CORS, "content-type": JSON_TYPE, "cache-control": cache, "x-content-type-options": "nosniff", ...extra } });

export async function GET(req: Request, ctx: { params: Promise<{ address: string }> }) {
  if (!rateLimit(`sn:token-meta:${callerIp(req)}`, RATE_PER_MIN, 60_000)) return fail(429, "Too many requests.", "no-store", { "retry-after": "60" });
  try {
    const { address } = await ctx.params;
    const got = await starknetTokenMeta(address);
    if (got.status !== 200) {
      if (got.status === 400) return fail(400, got.error, "public, max-age=3600");
      if (got.status === 404) return fail(404, got.error, "public, max-age=60, s-maxage=60");
      return fail(503, got.error, "no-store", { "retry-after": "30" });
    }
    return new Response(JSON.stringify(got.meta), {
      status: 200,
      headers: { ...CORS, "content-type": JSON_TYPE, "cache-control": "public, max-age=300, s-maxage=300, stale-while-revalidate=600", "x-content-type-options": "nosniff" },
    });
  } catch {
    return fail(503, "Unavailable - try again shortly.", "no-store", { "retry-after": "30" });
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
