import { tapeWindow } from "@/lib/server/tokenCandles";
import { NextResponse } from "next/server";
import { getTrades, tradesStaleSince, tradesUnread } from "@/lib/server/read";
import { isMoveChain, moveTrades } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { CHAINS, DEFAULT_CHAIN } from "@/lib/chains";
import { MERGE_LOOKBACK_S, remoteFillsSettled, withRemoteFills } from "@/lib/server/remoteFills";
import { homeOfCopy } from "@/lib/multichain/oraclePools";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { storeReady } from "@/lib/server/tradeStore";
import { evmAppChain, kickFollow, kickStream, padTrades } from "@/lib/server/tradeIndexer";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// THE TRADE STORE ANSWERS (lib/server/tradeStore.ts, filled by lib/server/tradeIndexer.ts): this
// route reads disk only, never a chain. `syncing` + `history` say how much of the token's history
// is stored (a token first asked for here is queued for the indexer and answers `syncing: true`).
// LIVE: `?since=<unix s>` is the trade list's 3 s poll (lib/client/liveTrades): the stored trades at
// or after `since`, uncached; `&fresh=1` (the viewer's own trade just confirmed) asks the chain's
// follower to read the newest blocks now (the answer does not wait for it: the next poll has it).
const liveHeaders = { "cache-control": "no-store" };
// ?limit=<n> (no `since`): the tape's newest trades within the last 24 h, at most n, plus `total` (the full history's count,
// so "Trades 157" still says 157). The chart reads its history as candles (/candles?tf=) instead of the whole tape: UNIPAD's
// full tape was 9,059 trades = 778 KB gz on every load and every 15 s (2026-11-11).
function windowed<T extends { trades: { time: number }[] }>(body: T, limit: number | null, ink = false): T & { total?: number } {
  if (limit === null) return body;
  return { ...body, trades: tapeWindow(body.trades, limit, Math.floor(Date.now() / 1000), ink), total: body.trades.length };
}

export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  let { address } = await params;
  const u = new URL(req.url);
  let chain = u.searchParams.get("chain") ?? DEFAULT_CHAIN;
  // A MULTI-CHAIN TOKEN HAS ONE CHART: its home pool's trades, with each remote fill (a Robinhood v4 hook, a Starknet
  // market) in place of the keeper's home replay of it (lib/server/remoteFills.ts). A copy's address answers with home's.
  const copyOf = homeOfCopy(CHAINS.find((c) => c.key === chain)?.chainId ?? -1, address);
  const homeKey = copyOf ? CHAINS.find((c) => c.chainId === copyOf.home)?.key : null;
  if (copyOf && homeKey) { chain = homeKey; address = copyOf.homeToken; }
  const homeId = CHAINS.find((c) => c.key === chain)?.chainId;
  const sinceRaw = u.searchParams.get("since");
  const since = sinceRaw !== null && /^\d{1,12}$/.test(sinceRaw) ? Number(sinceRaw) : null;
  const fresh = since !== null && u.searchParams.get("fresh") === "1";
  const limRaw = u.searchParams.get("limit");
  const limit = since === null && limRaw && /^\d{1,5}$/.test(limRaw) ? Math.max(1, Math.min(Number(limRaw), 5000)) : null;
  // (the live poll gets its own budget: 1.5 s while a page is looked at is 40 a minute; room for a few tabs)
  if (!rateLimit(`trades${since !== null ? ":live" : ""}:${callerIp(req)}`, since !== null ? 150 : 90, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const move = isMoveChain(chain);
  // A Sui Market object id or an Aptos token address: 0x + up to 64 hex; every other chain is EVM.
  if (move ? !/^0x[0-9a-fA-F]{1,64}$/.test(address) : !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: "bad address" }, { status: 400 });
  }
  if (!move && !evmAppChain(chain)) return NextResponse.json({ error: "unknown chain" }, { status: 400 });
  try {
    if (chain !== "ink-mainnet" && storeReady()) { // (Ink's one source is the pad's history: read.ts getTrades)
      if (fresh) { kickFollow(chain); if (!move) kickStream(chain, address); }
      // (a live poll merges remote fills over a wider window, then keeps what is new: an older fill must find its own
      // replay, not a newer one with the same amounts)
      const a = padTrades(chain, address, since !== null && homeId != null ? since - MERGE_LOOKBACK_S : since);
      a.trades = await withRemoteFills(homeId, address, a.trades, since);
      return NextResponse.json(windowed(a, limit), { headers: since !== null || a.syncing || !remoteFillsSettled(homeId, address) ? liveHeaders : cdnHeaders(2, 20) });
    }
    // The store did not open (logged at boot): the chain read this route used before it.
    if (move) return NextResponse.json(windowed({ trades: (await moveTrades(chain, address)).filter((t) => since === null || t.time >= since) }, limit), { headers: liveHeaders });
    if (since !== null) {
      const t = await getTrades(chain, address, { fresh, noWait: true });
      return NextResponse.json(t && !(t.length === 0 && tradesUnread(chain, address)) ? { trades: await withRemoteFills(homeId, address, t.filter((x) => x.time >= since - (homeId != null ? MERGE_LOOKBACK_S : 0)), since) } : { trades: [], pending: true }, { headers: liveHeaders });
    }
    const tape = await getTrades(chain, address);
    // A scan that failed with nothing good to fall back on is NOT an empty history: say so (the page keeps what it has,
    // or shows "-"), and never let a CDN keep it.
    if (tape.length === 0 && tradesUnread(chain, address)) {
      return NextResponse.json({ error: "The trade history could not be read just now.", unread: true }, { status: 503, headers: liveHeaders });
    }
    // Ink: a copy that is at most 5 s old, so that a page asking every 6 s gets a new one each time (with 30 s of grace it
    // was handed the last one, and saw a trade a poll late). Where the nodes have been away for minutes the answer says so.
    const ink = chain === "ink-mainnet", late = tradesStaleSince(chain);
    const body = windowed({ trades: await withRemoteFills(homeId, address, tape), ...(late ? { stale: true, asOf: late } : {}) }, limit, ink);
    return NextResponse.json(body, { headers: ink ? cdnHeaders(3, 2) : cdnHeaders(3, 30) });
  } catch (e: any) {
    return apiFail("read", e, { trades: [] });
  }
}
