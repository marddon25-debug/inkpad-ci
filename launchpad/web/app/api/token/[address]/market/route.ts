import { NextResponse } from "next/server";
import { swr } from "@/lib/server/swr";
import { marketData, marketUnread } from "@/lib/server/marketdata";
import { arcLauncherMarket } from "@/lib/server/arcLauncherRead";
import { isMoveChain } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN } from "@/lib/chains";
import { cdnHeaders } from "@/lib/server/cdnCache";

export const dynamic = "force-dynamic";
// Heavy on chains with no Blockscout (BSC): the holder/liquidity scan can outrun the default
// serverless budget on a cold start. Give it room (capped to the plan max) so the first load
// returns real data instead of a null the client has to poll past.
export const maxDuration = 60;
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const chain = new URL(req.url).searchParams.get("chain") ?? DEFAULT_CHAIN;
  if (!rateLimit(`market:${callerIp(req)}`, 60, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  if (isMoveChain(chain)) return NextResponse.json({ market: null }); // Move chains have no EVM market feed
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: "bad address" }, { status: 400 });
  }
  try {
    // Ink: made anew from what is read anyway (lib/inkpad/server/figures.ts). One copy, for seconds: with this route's own
    // store, the market read's and the CDN's 330 s on top of each other a trade stood in it 40 to 60 s late.
    if (chain === "ink-mainnet") {
      const market = await marketData(chain, address);
      return NextResponse.json({ market }, { headers: marketUnread(market) ? cdnHeaders(2, 2) : cdnHeaders(6, 2) });
    }
    // ArcV4Launcher tokens: v4 pool state + the token's own Transfer logs for holders.
    // Memoized per token (fresh 10 s, served stale up to 2 min while one refresh runs): this read walks pool
    // state and Transfer logs and took 0.5-1.5 s on EVERY request.
    // Arc: 3 s fresh - the launcher's holder sweep is incremental (only new blocks), so a holder who just bought
    // shows within seconds instead of 10; the page re-reads this right after a new trade lands on its tape.
    const market = await swr(`market:${chain}:${address.toLowerCase()}`, chain === "arc-mainnet" ? 3_000 : 10_000, 120_000, async () => {
      const arc = chain === "arc-mainnet" ? await arcLauncherMarket(address).catch(() => null) : null;
      return arc ?? (await marketData(chain, address));
    }, marketUnread);
    // (an answer with a "-" in it lives for seconds on the CDN too: enough for a crowd, gone by the next poll)
    return NextResponse.json({ market }, { headers: marketUnread(market) ? cdnHeaders(2, 5) : cdnHeaders(30, 300) });
  } catch (e: any) {
    return apiFail("read", e, { market: null });
  }
}
