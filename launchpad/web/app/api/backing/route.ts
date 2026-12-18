import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { backingFor } from "@/lib/server/backing";
import { requireChain } from "@/lib/chains";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

/**
 * GET /api/backing?chain=&size=
 *
 * The priced payout-asset list: cheapest-first, one live price-impact number per asset at
 * the caller's trade size, the full size curve behind it, a per-asset availability flag with
 * a reason, and the timestamp of the measurement itself.
 *
 * `size` is in WHOLE units of the chain's base asset ("0.25" = 0.25 BNB) and callers should
 * pass the size they will actually convert - on BNB Chain the same asset can read 0.2% at
 * 1 BNB and 29% at 2, so a default is a guess and the caller usually knows better.
 *
 * `assets: []` is NOT in the error payload on purpose. An empty list renders as "no options",
 * which is a claim about the chain; the caller has to be able to tell a failed measurement
 * from a chain with nothing on it, and `error` + no `assets` key is the only shape that says
 * "we do not know" out loud.
 */
export async function GET(req: Request) {
  try {
    // A cold measurement is ~30 multicalls, so this is deliberately tighter than the polling
    // routes: the picker fetches on mount and on a size change, not on every keystroke
    // (search filters the list the client already holds).
    if (!rateLimit(`backing:${callerIp(req)}`, 20, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    }
    const url = new URL(req.url);
    const chain = requireChain(url.searchParams.get("chain")); // 400 rather than another chain's assets
    // `token` prices ONE extra address alongside the list, for the custom escape hatch. It is
    // deliberately the same endpoint and the same gate: a creator who types an address is
    // making the same irreversible choice as one who clicks a row, and a second, laxer code
    // path for the typed case is exactly how an ungated asset ships.
    return NextResponse.json(await backingFor(chain.key, url.searchParams.get("size"), url.searchParams.get("token")), { headers: cdnHeaders(30, 300) });
  } catch (e: any) {
    return apiFail("backing", e);
  }
}
