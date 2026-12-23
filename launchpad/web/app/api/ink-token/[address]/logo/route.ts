import { inkLogoBytes } from "@/lib/inkpad/tokenMeta";
import { inkPublicToken } from "@/lib/inkpad/server/publicToken";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS" };
export async function OPTIONS() { return new Response(null, { status: 204, headers: CORS }); }
const SAY = { 404: "not found", 429: "too many requests", 503: "could not read the token" } as const;

/** GET /api/ink-token/<address>/logo: the token's logo as an image file, from its on-chain metadata. */
export async function GET(req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  try {
    const got = await inkPublicToken(req, address);
    if (!got.token) return new Response(SAY[got.status], { status: got.status, headers: { ...CORS, ...got.headers } });
    const logo = inkLogoBytes(got.token.logo);
    if (!logo) return new Response("no logo", { status: 404, headers: CORS });
    // the metadata is written once at launch and cannot change, so the image is cached for good
    const bin = atob(logo.base64);
    const bytes = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(new Blob([bytes], { type: logo.mime }), {
      headers: { ...CORS, "content-type": logo.mime, "x-content-type-options": "nosniff", "cache-control": "public, max-age=86400, s-maxage=31536000, immutable" },
    });
  } catch {
    return new Response(SAY[503], { status: 503, headers: CORS });
  }
}
