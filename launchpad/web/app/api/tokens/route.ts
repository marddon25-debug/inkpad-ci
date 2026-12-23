import { cachedGET, PART_HEADER } from "@/lib/server/routeCache";
import { isUnlisted } from "@/lib/unlistedTokens";
import { hiddenFromFeeds } from "@/lib/feedHidden";
import { NextResponse } from "next/server";
import { feedStatus, listTokens } from "@/lib/server/read";
import { isMoveChain, listMoveStrict } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN } from "@/lib/chains";
import { withReadDeadline } from "@/lib/readDeadline";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { aptosResetState } from "@/lib/server/aptos/resetState";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { inkListRow } from "@/lib/inkpad/listRow";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

async function getUncached(req: Request) {
  const chain = new URL(req.url).searchParams.get("chain") ?? DEFAULT_CHAIN;
  // ?listed=1: a LISTING (chain page, terminal, scan, swap): the owner's own tokens are hidden from feeds for now
  // (lib/feedHidden.ts). Without it (owner page, LP fees, locks, DAO…) every token, as before.
  const listed = new URL(req.url).searchParams.get("listed") === "1";
  if (!rateLimit(`tokens:${callerIp(req)}`, 90, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const t0 = Date.now();
  try {
    // Unlisted by the owner (2026-10-17; its token page answers not found, app/api/token/[address]): off the feed too.
    const tokens = (await withReadDeadline(isMoveChain(chain) ? listMoveStrict(chain) : listTokens(chain)))
      .filter((t) => !isUnlisted(chain, t.address) && !(listed && hiddenFromFeeds(chain, t.address, t.creator)));
    // A list the pad knows to be longer: nothing of it read = say so (the page keeps what it has and asks again); a part of
    // it = served for seconds, never kept as the list.
    const st = isMoveChain(chain) ? null : feedStatus(chain);
    const short = !!st && st.served < st.known;
    if (st && short && st.served === 0) throw Object.assign(new Error("the token list did not read just now"), { status: 503 });
    // Server-Timing surfaces the scan cost in DevTools' network panel, so a regression in
    // the feed's RPC budget shows up as a number instead of "the page feels slow".
    return NextResponse.json({ tokens: INKPAD_SITE && listed ? tokens.map(inkListRow) : tokens }, { headers: { ...(short ? { ...cdnHeaders(2, 5), [PART_HEADER]: "1" } : INKPAD_SITE ? cdnHeaders(25, 4) : cdnHeaders(15, 120)), "server-timing": `feed;dur=${Date.now() - t0};desc="${tokens.length} tokens"` } });
  } catch (e: any) {
    // An Aptos test network that was reset: an empty list and the reason in words, not a 500 "read failed".
    const reset = await aptosResetState(chain).catch(() => null);
    if (reset) return NextResponse.json({ tokens: [], reset: true, notice: reset, error: reset }, { headers: cdnHeaders(15, 120) });
    return apiFail("read", e, { tokens: [] });
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  // (INK Launcher: the list itself is held for seconds. With this store and the CDN's old copies on top of it, a token just
  // launched stood on the site 40 s to 2 minutes later.)
  if (INKPAD_SITE) return getUncached(req);
  return cachedGET(req, 10000, 120000, (r) => getUncached(r));
}
