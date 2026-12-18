// GET /api/starknet/prices/stream[?tokens=<t1,t2,…>] — Starknet live prices (owner 2026-12-07: "prices needs to be
// updated in real time"). Server-Sent Events from ONE in-process fan-out (lib/starknet/priceBus.ts): the trade
// indexer publishes each token's price after a LANDED read (accepted block, never pending), changed values only,
// coalesced into one batch per 400 ms. A connection costs no upstream read of its own.
// Events: `ready` {tokens}, `p` [{t, p, m, c, at}] (the last known prices at once, then each changed batch). A comment
// every 15 s keeps proxies open. `t` [{t, s, v, h, at}]: each landed trade of a wanted token (merged per tx), so its card
// flashes green / red whether or not the price moved. `?bigbuys=1` adds `bigbuy` events ({token, symbol, logo, valueUsd, trader, txHash,
// time}: landed buys of $500+ of $STARKPAD and STARKPad launches, the last minute's at once; without tokens, no prices). `?once=1`: the same prices as JSON (the page's fallback poll when the stream drops).
// Every machine runs the trade indexer (lib/server/leader.ts), so any machine answers: no leader replay.
import { callerIp } from "@/lib/server/apiError";
import { priceBusStats, priceKey, priceSnapshot, recentBigBuys, subscribeBigBuys, subscribePrices, subscribeTrades, type PriceTick } from "@/lib/starknet/priceBus";
import { snWatchPrices } from "@/lib/server/tradeIndexer";
import { coalesced, envInt, jsonBody } from "@/lib/server/loadShed";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const MAX_TOKENS = 200;
const MAX_STREAMS = envInt("SN_PRICE_STREAMS_MAX", 8_000);
const MAX_PER_IP = 8;
const G = globalThis as { __snPriceStreams?: { n: number; ip: Map<string, number> } };
const S = (G.__snPriceStreams ??= { n: 0, ip: new Map() });

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  if (q.has("stats")) return Response.json({ ...priceBusStats(), streams: S.n }, { headers: { "cache-control": "no-store" } });
  const raw = (q.get("tokens") || "").split(",").map((t) => t.trim()).filter((t) => /^0x[0-9a-fA-F]{1,64}$/.test(t)).slice(0, MAX_TOKENS);
  const big = q.get("bigbuys") === "1";
  const want = raw.length ? new Set(raw.map(priceKey).filter(Boolean)) : big ? new Set<string>() : null;
  if (raw.length) snWatchPrices(raw);

  if (q.get("once") === "1") {
    if (!rateLimit(`snprices:${callerIp(req)}`, 120, 60_000)) return Response.json({ error: "Too many requests." }, { status: 429 });
    const key = `${want ? [...want].sort().join(",") : "all"}|${big ? 1 : 0}`;
    return jsonBody(await coalesced(`snprices:${key}`, 1_000, () => ({ prices: priceSnapshot(want), ...(big ? { bigbuys: recentBigBuys() } : {}), at: Date.now() })), "public, max-age=0, s-maxage=1, stale-while-revalidate=2");
  }

  if (S.n >= MAX_STREAMS) return Response.json({ error: "busy" }, { status: 503, headers: { "retry-after": "5" } });
  const ip = callerIp(req);
  if ((S.ip.get(ip) || 0) >= MAX_PER_IP) return Response.json({ error: "Too many open streams." }, { status: 429 });
  S.ip.set(ip, (S.ip.get(ip) || 0) + 1);
  S.n++;

  const enc = new TextEncoder();
  let detach: (() => void) | null = null;
  let detachBig: (() => void) | null = null;
  let detachTrades: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    detach?.();
    detachBig?.();
    detachTrades?.();
    if (ping) clearInterval(ping);
    S.n--;
    const n = (S.ip.get(ip) || 1) - 1;
    if (n > 0) S.ip.set(ip, n); else S.ip.delete(ip);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (ev: string, data: unknown) => {
        if (closed) return;
        try { controller.enqueue(enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { stop(); }
      };
      controller.enqueue(enc.encode(`retry: 2000\nevent: ready\ndata: ${JSON.stringify({ tokens: want ? want.size : "all" })}\n\n`));
      const now = priceSnapshot(want);
      if (now.length) send("p", now);
      detach = subscribePrices((batch: PriceTick[]) => {
        const mine = want ? batch.filter((x) => want.has(x.t)) : batch;
        if (mine.length) send("p", mine);
      });
      detachTrades = subscribeTrades((batch) => {
        const mine = want ? batch.filter((x) => want.has(x.t)) : batch;
        if (mine.length) send("t", mine);
      });
      if (big) {
        for (const b of recentBigBuys()) send("bigbuy", b);
        detachBig = subscribeBigBuys((b) => send("bigbuy", b));
      }
      ping = setInterval(() => { if (closed) return; try { controller.enqueue(enc.encode(`: ping\n\n`)); } catch { stop(); } }, 15_000);
      req.signal.addEventListener("abort", () => { stop(); try { controller.close(); } catch { /* closed */ } });
    },
    cancel() { stop(); },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
