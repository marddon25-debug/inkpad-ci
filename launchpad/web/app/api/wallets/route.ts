import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { tokenWalletsFor, walletsFor } from "@/lib/server/wallets";
import { isMoveChain } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN, requireChain } from "@/lib/chains";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// /api/wallets?chain=…            -> the leaderboards + the smart-money rail
// /api/wallets?chain=…&token=0x…  -> tracked wallets on one token
//
// Both answers come from ONE cached sweep in lib/server/wallets.ts, and neither carries a
// PnL, a size or a volume for a wallet that has not signed the opt-in.

const EMPTY = { tracked: [], active: [], buying: [], rows: [] };
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

async function getUncached(req: Request) {
  const url = new URL(req.url);
  const chain = url.searchParams.get("chain") ?? DEFAULT_CHAIN;
  const token = (url.searchParams.get("token") ?? "").trim();
  try {
    // The board polls every 60s per viewer; 40/min leaves room for chain switching and a
    // second tab without letting one IP drive the profile fan-out behind the sweep.
    if (!rateLimit(`wallets:${callerIp(req)}`, 40, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down.", ...EMPTY }, { status: 429 });
    }
    requireChain(chain); // 400 on a bad chain instead of a 500 out of clientsFor
    if (isMoveChain(chain)) return NextResponse.json(EMPTY); // Move holder sweep not indexed yet
    if (token) {
      if (!isAddr(token)) return NextResponse.json({ error: "Not a token address.", ...EMPTY }, { status: 400 });
      return NextResponse.json(await tokenWalletsFor(chain, token), { headers: cdnHeaders(60, 600) });
    }
    return NextResponse.json(await walletsFor(chain), { headers: cdnHeaders(60, 600) });
  } catch (e: any) {
    return apiFail("wallets", e, EMPTY);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 30000, 600000, (r) => getUncached(r));
}
