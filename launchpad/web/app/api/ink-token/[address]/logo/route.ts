import { INKPAD } from "@/lib/inkpad/site";
import { inkLogoBytes } from "@/lib/inkpad/tokenMeta";
import { tokenInfoFor } from "@/lib/server/tokenInfo";
import { CHAINS } from "@/lib/chains";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS" };
export async function OPTIONS() { return new Response(null, { status: 204, headers: CORS }); }

/** GET /api/ink-token/<address>/logo: the token's logo as an image file, from its on-chain metadata. */
export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) return new Response("not found", { status: 404, headers: CORS });
  try {
    const t = await tokenInfoFor(INKPAD.chainKey, address);
    const logo = inkLogoBytes(t?.logoURI);
    if (!logo) return new Response("no logo", { status: 404, headers: CORS });
    // the metadata is written once at launch and cannot change, so the image is cached for good
    const bin = atob(logo.base64);
    const bytes = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(new Blob([bytes], { type: logo.mime }), {
      headers: { ...CORS, "content-type": logo.mime, "x-content-type-options": "nosniff", "cache-control": "public, max-age=86400, s-maxage=31536000, immutable" },
    });
  } catch {
    return new Response("could not read the token", { status: 503, headers: CORS });
  }
}
