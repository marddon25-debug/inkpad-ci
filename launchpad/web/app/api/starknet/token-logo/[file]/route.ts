import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { starknetTokenLogo } from "@/lib/server/starknet/listingMeta";

// GET /api/starknet/token-logo/{address}.png -> a STARKPad launch's logo at one stable URL: PNG, 512 px a side where the
// stored image is that large (lib/server/starknet/listingMeta.ts). Only images STARKPad stores itself (the creator's
// upload, checked by its bytes, or STARKPad's own logo): never a remote URL, never SVG or HTML. The address is the
// lowercase 0x + 64 hex spelling. The URL never changes, so caches keep it a day (a new upload shows within that).
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "Content-Type", "access-control-max-age": "86400" };
const RATE_PER_MIN = 120;

const fail = (status: number, error: string, cache: string, extra: Record<string, string> = {}) =>
  new Response(error, { status, headers: { ...CORS, "content-type": "text/plain; charset=utf-8", "cache-control": cache, "x-content-type-options": "nosniff", ...extra } });

export async function GET(req: Request, ctx: { params: Promise<{ file: string }> }) {
  if (!rateLimit(`sn:token-logo:${callerIp(req)}`, RATE_PER_MIN, 60_000)) return fail(429, "Too many requests.", "no-store", { "retry-after": "60" });
  try {
    const { file } = await ctx.params;
    const got = await starknetTokenLogo(file);
    if (got.status === 308) return new Response(null, { status: 308, headers: { ...CORS, location: got.location, "cache-control": "public, max-age=3600" } });
    if (got.status !== 200) return got.status === 404 ? fail(404, got.error, "public, max-age=60, s-maxage=60") : fail(503, got.error, "no-store", { "retry-after": "30" });
    if (req.headers.get("if-none-match") === got.etag) return new Response(null, { status: 304, headers: { ...CORS, etag: got.etag, "cache-control": "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800" } });
    return new Response(got.bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        ...CORS,
        "content-type": got.type,
        "content-length": String(got.bytes.length),
        "cache-control": "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
        etag: got.etag,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "content-disposition": "inline",
        "cross-origin-resource-policy": "cross-origin",
      },
    });
  } catch {
    return fail(503, "Try again shortly.", "no-store", { "retry-after": "30" });
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
