import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { OTC_TRADE_CHAINS, otcChain } from "@/lib/otc/config";
import { evmListings, solListings, type OtcListingView } from "@/lib/server/otc/chain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/listings[?chain=]  newest listings on every desk chain (or one), open and closed.
// A chain whose read failed is reported in `errors`, never silently left out.
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:list:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const want = new URL(req.url).searchParams.get("chain");
    const chains = want ? [otcChain(want)].filter((c) => c?.otc) : OTC_TRADE_CHAINS;
    if (want && !chains.length) return NextResponse.json({ error: "The OTC desk is not deployed on that chain." }, { status: 404 });
    const errors: Record<string, string> = {};
    const lists = await Promise.all(chains.map(async (c) => {
      try {
        return c!.family === "evm" ? await evmListings(c!) : await solListings(c!);
      } catch (e) {
        errors[c!.key] = (e as Error).message?.slice(0, 160) || "read failed";
        return [] as OtcListingView[];
      }
    }));
    return NextResponse.json({ listings: lists.flat(), errors, at: Date.now() }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("otc-listings", e, { listings: [] });
  }
}
