import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { pairingPrice } from "@/lib/server/pairing";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET ?chain=<key>&address=<pairing asset> - `{ usd }` per whole token, read now, for the
 *  create page's signing-time conversion of a USD market cap. `usd: null` = no live price. */
async function getUncached(req: Request) {
  const u = new URL(req.url);
  const chain = (u.searchParams.get("chain") ?? "").trim().slice(0, 32);
  const address = (u.searchParams.get("address") ?? "").trim().slice(0, 80);
  if (!/^[a-z0-9-]{2,32}$/.test(chain) || !/^0x[0-9a-fA-F]{1,64}$/.test(address)) {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  try {
    if (!rateLimit(`pairing-price:${callerIp(req)}`, 60, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    }
    const p = await pairingPrice(chain, address);
    return NextResponse.json({ usd: p?.usd ?? null, symbol: p?.symbol ?? null, at: Date.now() }, { headers: { "cache-control": "no-store" } });
  } catch (e: any) {
    return apiFail("pairing-price", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 10000, 120000, (r) => getUncached(r));
}
