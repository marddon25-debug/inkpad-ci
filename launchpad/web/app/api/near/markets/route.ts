import { NextResponse } from "next/server";
import { nearChain, nearFactories, nearLive } from "@/lib/chains";
import { readMarketState, readMarkets, type NearMarketEntry, type NearMarketState } from "@/lib/near/padNear";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

type Row = NearMarketEntry & {
  factory: string;
  state: Pick<NearMarketState, "phase" | "v_n" | "v_t" | "total_supply" | "progress_bps" | "holder_count" | "volume_near" | "trade_count"> | null;
};

const cache = new Map<string, { at: number; body: unknown }>();
const TTL_MS = 10_000;

/** GET /api/near/markets?chain=near-testnet|near-mainnet&offset=0&limit=30
 *  The factory's markets, newest first, each with its live curve state (null when the market
 *  could not be read). `{ live: false }` while the chain is not deployed. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const cfg = nearChain(url.searchParams.get("chain") ?? "near-testnet");
  if (!cfg) return NextResponse.json({ error: "unknown NEAR chain" }, { status: 400 });
  if (!nearLive(cfg)) return NextResponse.json({ live: false, chain: cfg.key, markets: [] });
  if (!rateLimit(`near-markets:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const offset = Math.max(0, Math.min(1_000_000, Number(url.searchParams.get("offset") ?? 0) | 0));
  const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? 30) | 0));
  const key = `${cfg.key}:${offset}:${limit}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return NextResponse.json(hit.body, { headers: { "cache-control": "no-store" } });
  try {
    // The current factory first, then legacy ones (a legacy factory that fails to answer is skipped).
    const lists = await Promise.all(nearFactories(cfg).map((f, i) =>
      readMarkets({ rpcUrls: cfg.rpcUrls, factory: f }, offset, limit, true).then((l) => l.map((e) => ({ ...e, factory: f })), (e) => { if (i === 0) throw e; return []; })));
    const entries = lists.flat().sort((a, b) => Number(b.created_ms) - Number(a.created_ms)).slice(0, limit);
    const rows: Row[] = await Promise.all(entries.map(async (e) => {
      if (e.status !== "Live") return { ...e, state: null };
      try {
        const s = await readMarketState(cfg, e.token);
        return { ...e, state: { phase: s.phase, v_n: s.v_n, v_t: s.v_t, total_supply: s.total_supply, progress_bps: s.progress_bps, holder_count: s.holder_count, volume_near: s.volume_near, trade_count: s.trade_count } };
      } catch {
        return { ...e, state: null };
      }
    }));
    const body = { live: true, chain: cfg.key, factory: cfg.factory, markets: rows };
    cache.set(key, { at: Date.now(), body });
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
    return NextResponse.json(body, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("near-markets", e, { live: true, markets: [] });
  }
}
