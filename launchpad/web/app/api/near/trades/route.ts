import { NextResponse } from "next/server";
import { isNearMarketAccount, nearChain, nearLive } from "@/lib/chains";
import { readRecentTrades } from "@/lib/near/padNear";
import { fetchTradeHistory, mergeTrades, tradeToJson, tradesFromRing } from "@/lib/near/events";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const cache = new Map<string, { at: number; body: unknown }>();
const TTL_MS = 15_000;

/** GET /api/near/trades?chain=near-testnet&token=<symbol>.<factory>
 *  Every trade of an UniPad NEAR market, oldest first: FastNEAR's indexed transactions merged
 *  with the market's own recent_trades ring. `source` says which answered ("indexer", "ring" or
 *  "none"); amounts are decimal strings. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const cfg = nearChain(url.searchParams.get("chain") ?? "");
  const token = url.searchParams.get("token") ?? "";
  if (!cfg) return NextResponse.json({ error: "unknown NEAR chain" }, { status: 400 });
  if (!nearLive(cfg)) return NextResponse.json({ error: `${cfg.label} is not live yet` }, { status: 404 });
  if (!isNearMarketAccount(cfg, token)) return NextResponse.json({ error: "not a market of this factory" }, { status: 400 });
  if (!rateLimit(`near-trades:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const key = `${cfg.key}:${token}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return NextResponse.json(hit.body, { headers: { "cache-control": "no-store" } });

  const [hist, ring] = await Promise.allSettled([
    fetchTradeHistory(cfg, token, { maxTxs: 400, timeoutMs: 8_000 }),
    readRecentTrades(cfg, token, 32),
  ]);
  const indexed = hist.status === "fulfilled" ? hist.value.trades : [];
  const recent = ring.status === "fulfilled" ? tradesFromRing(token, ring.value) : [];
  const trades = mergeTrades(indexed, recent);
  const body = {
    source: hist.status === "fulfilled" ? "indexer" : ring.status === "fulfilled" ? "ring" : "none",
    complete: hist.status === "fulfilled" && hist.value.complete,
    indexerError: hist.status === "rejected" ? String((hist.reason as Error)?.message ?? hist.reason).slice(0, 200) : undefined,
    trades: trades.map(tradeToJson),
  };
  if (body.source !== "none") {
    cache.set(key, { at: Date.now(), body });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
  }
  return NextResponse.json(body, { status: body.source === "none" ? 502 : 200, headers: { "cache-control": "no-store" } });
}
