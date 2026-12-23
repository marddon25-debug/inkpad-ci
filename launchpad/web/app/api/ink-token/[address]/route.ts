import { NextResponse } from "next/server";
import { getAddress } from "viem";
import { INKPAD } from "@/lib/inkpad/site";
import { inkTokenMetadata } from "@/lib/inkpad/tokenMeta";
import { inkPublicToken } from "@/lib/inkpad/server/publicToken";
import { siteUrl, TOKEN_DECIMALS, TOTAL_SUPPLY_RAW } from "@/lib/server/tokenInfo";
import { requireChain } from "@/lib/chains";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS" };
export async function OPTIONS() { return new Response(null, { status: 204, headers: CORS }); }
const SAY = { 404: "not found", 429: "Too many requests.", 503: "could not read the token" } as const;

/** GET /api/ink-token/<address>: an Ink token's public metadata (see lib/inkpad/tokenMeta.ts). */
export async function GET(req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  try {
    const got = await inkPublicToken(req, address), t = got.token;
    if (!t) return NextResponse.json({ error: SAY[got.status] }, { status: got.status, headers: { ...CORS, ...got.headers } });
    const base = siteUrl("/").replace(/\/+$/, ""), at = getAddress(t.address);
    const facts = {
      address: at, chainId: requireChain(INKPAD.chainKey).chainId, name: t.name, symbol: t.symbol, decimals: TOKEN_DECIMALS, totalSupply: TOTAL_SUPPLY_RAW,
      description: t.description, logoURI: t.logo, website: t.socials?.website ?? t.utilityUrl ?? "", creator: getAddress(t.creator), socials: { ...t.socials },
    };
    return NextResponse.json(inkTokenMetadata(facts, base, `${base}${INKPAD.home}/token/${at}`), {
      headers: { ...CORS, "cache-control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400" },
    });
  } catch {
    return NextResponse.json({ error: SAY[503] }, { status: 503, headers: CORS });
  }
}
