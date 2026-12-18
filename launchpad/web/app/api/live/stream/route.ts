// GET /api/live/stream?chain=<chain>&tokens=<t1,t2,…>[&maker=<wallet>&ticket=<stream ticket>] (EVM makers; Sui /
// Starknet makers still pass &auth=<their capability>)
// Server-Sent Events for watched orders: the watcher's own price for each token the moment it moves
// (Arc launcher pools straight from the PoolManager Swap feed), and, for an authorized maker, each of
// that wallet's orders the moment its status changes (triggered / expired / done). Replaces the page's
// 0.5 s quote poll + 2 s list poll: one connection, fan-out from one upstream (lib/server/live/bus.ts).
// Events: `ready` {tokens}, `p` {t, p, m, b?, at}, `o` {order}. A comment every 15 s keeps proxies open.
// `?stats=1` → watcher / feed / stream counters (public, no order data).
import { callerIp } from "@/lib/server/apiError";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { busAttach, busClients, type BusClient, type BusPrice } from "@/lib/server/live/bus";
import { conditionAuthorized } from "@/lib/server/live/conditionAuth";
import { streamTicketMaker } from "@/lib/server/live/streamTicket";
import { conditionQuote } from "@/lib/server/live/conditions";
import { watcherStats } from "@/lib/server/live/watcher";
import { arcLauncherPoolState } from "@/lib/server/arcLauncherRead";
import { arcFeedWatch } from "@/lib/server/live/arcFeed";
import { streamChain } from "@/lib/server/live/streamChains";
import type { ConditionOrder } from "@/lib/live/conditionTypes";
import { leaderReplay } from "@/lib/server/leader";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const MAX_TOKENS = 20;
// Per machine / per IP caps: a stream is cheap (no upstream of its own) but holds a socket.
const MAX_STREAMS = Number(process.env.LIVE_STREAM_MAX) || 8_000;
const MAX_PER_IP = 12;
const G = globalThis as { __unipadStreamsByIp?: Map<string, number> };
const perIp = (G.__unipadStreamsByIp ??= new Map());

export async function GET(req: Request) {
  // Served by the leader machine only (lib/server/leader.ts): its pushes come from the conditional-order watcher's in-process bus, which only the leader runs. A no-op on a single machine.
  const replay = leaderReplay(); if (replay) return replay;

  if (!LIVE_ORDERS_ENABLED) return Response.json({ error: "not found" }, { status: 404 });
  const q = new URL(req.url).searchParams;
  if (q.has("stats")) {
    // Sui / Starknet watchers only exist where their modules were loaded on this process; a failed import reads null.
    const [sui, sn] = await Promise.all([
      import("@/lib/server/sui/conditions").then((m) => m.suiWatchStats()).catch(() => null),
      import("@/lib/server/starknet/conditions").then((m) => m.snWatchStats()).catch(() => null),
    ]);
    return Response.json({ streams: busClients(), ...watcherStats(), sui, starknet: sn }, { headers: { "cache-control": "no-store" } });
  }
  const chain = (q.get("chain") || "arc-mainnet").slice(0, 32);
  // Sui / Starknet: their own address shapes, wallet check and quote (lib/server/live/streamChains.ts).
  const other = streamChain(chain);
  const tokens = [...new Set((q.get("tokens") || "").split(",").map((t) => (other ? other.key(t) : t.trim().toLowerCase())))].filter((t) => (other ? !!t : /^0x[0-9a-f]{40}$/.test(t))).slice(0, MAX_TOKENS);
  const makerRaw = q.get("maker") || "";
  let maker: string | null = null;
  if (makerRaw && other) {
    const m = other.key(makerRaw);
    if (!m) return Response.json({ error: "bad maker" }, { status: 400 });
    if (!(await other.authorized(req.url, m, (q.get("auth") || "").slice(0, 8_000)))) return Response.json({ error: "Sign in to stream your orders." }, { status: 401 });
    maker = m;
  } else if (makerRaw) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(makerRaw)) return Response.json({ error: "bad maker" }, { status: 400 });
    // EventSource cannot send headers. Preferred: a read-only stream ticket minted by POST /api/live/stream/ticket
    // (audit 2026-11-02 BSO-2). Still accepted from pages loaded before that: the credential itself in the query.
    const ticket = q.get("ticket");
    if (ticket) {
      if ((await streamTicketMaker(ticket.slice(0, 64))) !== makerRaw.toLowerCase()) return Response.json({ error: "Sign in to stream your orders." }, { status: 401 });
    } else {
      const auth = (q.get("auth") || "").slice(0, 4_000);
      const authReq = new Request(req.url, { headers: { "x-cond-auth": auth, "x-account-session": auth } });
      if (!(await conditionAuthorized(authReq, makerRaw))) return Response.json({ error: "Sign in to stream your orders." }, { status: 401 });
    }
    maker = makerRaw.toLowerCase();
  }
  if (!tokens.length && !maker) return Response.json({ error: "tokens= or maker=" }, { status: 400 });
  if (busClients() >= MAX_STREAMS) return Response.json({ error: "busy" }, { status: 503, headers: { "retry-after": "5" } });
  const ip = callerIp(req);
  if ((perIp.get(ip) || 0) >= MAX_PER_IP) return Response.json({ error: "Too many open streams." }, { status: 429 });
  perIp.set(ip, (perIp.get(ip) || 0) + 1);

  const enc = new TextEncoder();
  let detach: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    detach?.();
    if (ping) clearInterval(ping);
    const n = (perIp.get(ip) || 1) - 1;
    if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (ev: string, data: unknown) => {
        if (closed) return;
        try { controller.enqueue(enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { stop(); }
      };
      const last = new Map<string, number>();
      const price = (p: BusPrice) => {
        if (last.get(p.token) === p.priceUsd && !p.sqrtPriceX96) return; // unchanged prints are not resent
        last.set(p.token, p.priceUsd);
        // s / L: the pool state after the swap, so the page quotes locally (lib/arcV4Quote.ts) without a read.
        send("p", { t: p.token, p: p.priceUsd, m: p.mcapUsd, b: p.block, at: p.seenAt, ...(p.sqrtPriceX96 ? { s: p.sqrtPriceX96, L: p.liquidity } : {}) });
      };
      const client: BusClient = { tokens: new Set(tokens.map((t) => `${chain}|${t}`)), maker, price, order: (o: ConditionOrder) => send("o", o) };
      detach = busAttach(client);
      controller.enqueue(enc.encode(`retry: 2000\nevent: ready\ndata: ${JSON.stringify({ tokens: tokens.length })}\n\n`));
      ping = setInterval(() => { if (closed) return; try { controller.enqueue(enc.encode(`: ping\n\n`)); } catch { stop(); } }, 15_000);
      req.signal.addEventListener("abort", () => { stop(); try { controller.close(); } catch { /* closed */ } });
      // The current price at once (the watcher's own read, single-flight per token), then pushes.
      await Promise.all(tokens.map(async (t) => {
        // Arc launcher pools: the pool snapshot for local quotes, and the push feed for this token from now on.
        if (chain === "arc-mainnet" && q.get("pool") === "1") {
          const ps = await arcLauncherPoolState(t).catch(() => null);
          if (ps) { send("pool", { t, ...ps }); void arcFeedWatch(t); }
        }
        const cq = other ? await other.quote(t) : await conditionQuote(chain, t).catch(() => null);
        if (cq && cq.priceUsd > 0) price({ chain, token: t, priceUsd: cq.priceUsd, mcapUsd: cq.mcapUsd, seenAt: Date.now() });
      }));
    },
    cancel() { stop(); },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
