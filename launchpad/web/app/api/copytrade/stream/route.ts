// GET /api/copytrade/stream?w=<wallet>,<wallet>… - Server-Sent Events: the pump trades of up to
// 25 followed wallets, the moment the relay's upstream reports them (lib/server/copytradeRelay.ts).
// Public data only; nothing is stored. Each event: {"w","sig","slot","logs","at"} (+"any":true and
// no logs for a non-pump swap of a wallet listed in a=).
import { copytradeRelay, RELAY_MAX_WALLETS_PER_CLIENT, type RelayEvent } from "@/lib/server/copytradeRelay";
import { pumpLeaderboard } from "@/lib/server/copytrade/leaderboard";
import { traderHistory } from "@/lib/server/copytrade/history";
import { leaderReplay } from "@/lib/server/leader";

export const dynamic = "force-dynamic";
const SLOW_CLIENT_CHUNKS = 500;

export async function GET(req: Request) {
  // Served by the leader machine only (lib/server/leader.ts): its leaderboard/history stats are the leader's own stream. A no-op on a single machine.
  const replay = leaderReplay(); if (replay) return replay;

  const url = new URL(req.url);
  if (url.searchParams.has("stats")) return Response.json({ ...copytradeRelay().stats(), leaderboard: pumpLeaderboard().sizes(), history: traderHistory().sizes() }, { headers: { "cache-control": "no-store" } });
  const wallets = (url.searchParams.get("w") ?? "").split(",").map((s) => s.trim()).filter((s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s));
  if (!wallets.length) return Response.json({ error: "w= one or more Solana wallets" }, { status: 400 });
  if (wallets.length > RELAY_MAX_WALLETS_PER_CLIENT) return Response.json({ error: `at most ${RELAY_MAX_WALLETS_PER_CLIENT} wallets` }, { status: 400 });
  // a= the subset of w whose non-pump swaps are wanted too (watched wallets).
  const any = (url.searchParams.get("a") ?? "").split(",").map((x) => x.trim()).filter((x) => wallets.includes(x));
  const enc = new TextEncoder();
  let detach: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  const stop = () => { detach?.(); detach = null; if (ping) clearInterval(ping); ping = null; };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Backpressure: a tab that stopped reading (asleep laptop, dead network) is evicted once SLOW_CLIENT_CHUNKS
      // events queue up unread, instead of holding them in this server's memory forever. EventSource reconnects it.
      const send = (e: RelayEvent) => {
        if ((controller.desiredSize ?? 0) < -SLOW_CLIENT_CHUNKS) { stop(); try { controller.close(); } catch { /* closed */ } return; }
        controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      };
      try {
        detach = copytradeRelay().attach(wallets, send, any);
      } catch (e) {
        controller.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify({ error: (e as Error).message })}\n\n`));
        controller.close();
        return;
      }
      // Jittered reconnect: after a deploy thousands of tabs come back spread over ~1-5 s, not in one burst.
      controller.enqueue(enc.encode(`retry: ${1000 + Math.floor(Math.random() * 4000)}\nevent: ready\ndata: ${JSON.stringify({ wallets: wallets.length })}\n\n`));
      // A comment every 15 s keeps proxies (Fly's edge included) from closing an idle stream.
      ping = setInterval(() => { try { controller.enqueue(enc.encode(`: ping\n\n`)); } catch { stop(); } }, 15_000);
      req.signal.addEventListener("abort", () => { stop(); try { controller.close(); } catch { /* closed */ } });
    },
    cancel() { stop(); },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
