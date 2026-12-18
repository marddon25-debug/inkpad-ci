import { NextResponse } from "next/server";
import { INKPAD } from "@/lib/inkpad/site";
import { inkTokenMetadata } from "@/lib/inkpad/tokenMeta";
import { tokenInfoFor, siteUrl } from "@/lib/server/tokenInfo";
import { CHAINS } from "@/lib/chains";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS" };
export async function OPTIONS() { return new Response(null, { status: 204, headers: CORS }); }

/** GET /api/ink-token/<address>: an Ink token's public metadata (see lib/inkpad/tokenMeta.ts). */
export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) {
    return NextResponse.json({ error: "not found" }, { status: 404, headers: CORS });
  }
  try {
    const t = await tokenInfoFor(INKPAD.chainKey, address);
    if (!t) return NextResponse.json({ error: "not found" }, { status: 404, headers: CORS });
    const base = siteUrl("/").replace(/\/+$/, "");
    return NextResponse.json(inkTokenMetadata(t, base, `${base}${INKPAD.home}/token/${t.address}`), {
      headers: { ...CORS, "cache-control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400" },
    });
  } catch {
    return NextResponse.json({ error: "could not read the token" }, { status: 503, headers: CORS });
  }
}
