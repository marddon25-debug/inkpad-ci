import { NextResponse } from "next/server";
import { walletInfoCached } from "@/lib/server/actions";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { DEFAULT_CHAIN, getChain } from "@/lib/chains";
import { isMoveChain } from "@/lib/server/moveRead";
import { rateLimit } from "@/lib/server/comments";
import { parseTrackedTokens } from "@/lib/featuredTokens";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  // DEFAULT_CHAIN (not a hardcoded "base") - on hosted builds "base" is filtered out
  // of NEXT_PUBLIC_CHAINS, so the old fallback resolved to a chain that isn't served.
  const url = new URL(req.url);
  const chain = url.searchParams.get("chain") ?? DEFAULT_CHAIN;
  const address = url.searchParams.get("address") ?? undefined;
  if (!rateLimit(`wallet:${callerIp(req)}`, 90, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  // An omitted address intentionally means the harmless local dev account. A supplied but
  // malformed address must never silently become that account and return the wrong wallet.
  if (address !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: "bad address" }, { status: 400 });
  }
  try {
    // Move chains (Sui/Aptos) are non-EVM: walletInfo() fires eth_* JSON-RPCs at a node that
    // can't answer them and throws. Return an empty native-wallet shape so Portfolio renders
    // cleanly - in-app buy/sell there runs through the Move wallet adapters, not this route.
    if (isMoveChain(chain)) {
      const c = getChain(chain);
      return NextResponse.json({
        address: address ?? "",
        ethBalance: 0,
        wethBalance: 0,
        baseSymbol: c.baseSymbol,
        nativeSymbol: c.nativeSymbol,
        holdings: [],
        unread: [],
      });
    }
    // Cached ~10 s per (wallet, chain) with single-flight: see walletInfoCached.
    return NextResponse.json(await walletInfoCached(chain, address, parseTrackedTokens(url.searchParams.get("tokens"))));
  } catch (e: any) {
    return apiFail("read", e);
  }
}
