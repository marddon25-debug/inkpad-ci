import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { analyze, analyzeListing, type AssetKind } from "@/lib/server/otc/risk";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/risk?chain=&listing=<id>                 a desk listing, priced against the market
// GET /api/otc/risk?chain=&address=[&tokenId=][&kind=]  any token / NFT / LP (the standalone tool)
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:risk:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const chain = q.get("chain") ?? "";
    const listing = q.get("listing");
    if (listing) {
      const r = await analyzeListing(chain, listing);
      if (!r) return NextResponse.json({ error: "No such listing." }, { status: 404 });
      return NextResponse.json(r, { headers: { "cache-control": "no-store" } });
    }
    const address = (q.get("address") ?? "").trim();
    const kindQ = q.get("kind");
    const kind = kindQ === "token" || kindQ === "nft" ? (kindQ as AssetKind) : undefined;
    const tokenId = q.get("tokenId") || undefined;
    if (tokenId && !/^\d{1,78}$/.test(tokenId)) return NextResponse.json({ error: "tokenId must be a whole number" }, { status: 400 });
    try {
      return NextResponse.json({ report: await analyze({ chain, address, kind, tokenId }) }, { headers: { "cache-control": "no-store" } });
    } catch (e) {
      const m = (e as Error).message;
      if (/unknown chain|not an address/.test(m)) return NextResponse.json({ error: m }, { status: 400 });
      throw e;
    }
  } catch (e) {
    return apiFail("otc-risk", e, {});
  }
}
