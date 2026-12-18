import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { searchTokens } from "@/lib/server/tokenSearch";
import { isStarkpadHost } from "@/lib/site";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/search?q=… : any token, any supported chain (lib/server/tokenSearch.ts). Cached per
// query on the server and the CDN, so typing costs one upstream call per distinct query.
// On a STARKPad host (starkpad.fun, starkpad.unipad.club), or with ?chain=starknet (what STARKPad's pages send, so a
// CDN entry never mixes the two answers): Starknet tokens only (owner 2026-12-16: "it has to be only starknet and for
// all pages, no search outside it"). Other sites keep the any-chain search.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  const starknetOnly = isStarkpadHost(host) || url.searchParams.get("chain") === "starknet";
  try {
    if (q.length < 2) return NextResponse.json({ q, hits: [] });
    if (!rateLimit(`search:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many searches - slow down.", hits: [] }, { status: 429 });
    return NextResponse.json(await searchTokens(q, { starknetOnly }), { headers: cdnHeaders(60, 300) });
  } catch (e: any) {
    return apiFail("search", e, { q, hits: [] });
  }
}
