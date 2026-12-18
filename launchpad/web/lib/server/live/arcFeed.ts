import "server-only";
// PUSH price feed for Arc v4 launcher pools: every launcher pool lives in ONE PoolManager, and its
// Swap event carries the post-swap sqrtPriceX96, so one logs subscription prices every pool the
// moment a swap lands, with no per-token RPC read. Measured 2026-10-29 on Arc mainnet
// (scripts/bench/order-trigger-latency.mjs, 150 s): the swap reaches us p50 42 ms / p95 166 ms
// after the block is first seen, against p50 360 ms / p95 605 ms for the old 250 ms poll.
//
// Upstreams: ARC_WS_URLS (comma separated) or publicnode + dRPC, the two keyless Arc websockets
// that delivered PoolManager logs (Blockdaemon refuses wss, QuickNode / rpc.mainnet.arc.io
// rate-limit). Every socket carries every swap; a log is forwarded once, from the first to deliver.
// Backstop: sockets drop silently, so every BACKSTOP_MS an HTTP getLogs reads the blocks since the
// last one seen and forwards anything the sockets missed. Late beats never.
//
// State is on globalThis: Next bundles each route separately, and the watcher (tick route) and the
// stream route must share one feed per process.
import { arcLauncherPoolInfo } from "@/lib/server/arcLauncherRead";
import { ARC_V4_POOL_MANAGER, ARC_V4_SWAP_TOPIC } from "@/lib/server/arcV4Events";
import { priceFromSwapLog, type FeedPrice, type FeedPool as Pool, type RawLog } from "@/lib/live/arcSwapPrice";
export type { FeedPrice };

type Listener = (p: FeedPrice) => void;
interface Feed {
  pools: Map<string, Pool>; // poolId (lowercase) -> pool
  tokens: Map<string, string | null>; // token -> poolId, or null = not a launcher pool
  last: Map<string, { block: number; logIndex: number; p: FeedPrice }>; // token -> newest print
  seen: Map<string, number>; // `${tx}:${logIndex}` -> at (dedupe across sockets + backstop)
  listeners: Set<Listener>;
  sockets: { url: string; ws: WebSocket | null; live: boolean; lastMsg: number; backoff: number }[];
  cursor: number; // newest block any source reported
  backstopAt: number;
  started: boolean;
  stats: { ws: number; backstop: number; emitted: number; dupes: number };
}

const BACKSTOP_MS = 1_500;
const BACKSTOP_SPAN = 400; // blocks per getLogs (~3 min of Arc); a longer gap is read in steps
const SILENT_MS = 20_000; // a socket with no message (newHeads arrive ~2/s) is reconnected
const WS_DEFAULT = ["wss://arc-rpc.publicnode.com", "wss://arc.drpc.org"];
const HTTP_DEFAULT = ["https://rpc.blockdaemon.mainnet.arc.io", "https://rpc.drpc.mainnet.arc.io", "https://arc-rpc.publicnode.com"];
const list = (env: string | undefined, dflt: string[], proto: RegExp) => {
  const got = String(env || "").split(",").map((s) => s.trim()).filter((s) => proto.test(s));
  return got.length ? got : dflt;
};

const G = globalThis as { __unipadArcFeed?: Feed };
function feed(): Feed {
  if (!G.__unipadArcFeed) {
    G.__unipadArcFeed = {
      pools: new Map(), tokens: new Map(), last: new Map(), seen: new Map(), listeners: new Set(),
      sockets: list(process.env.ARC_WS_URLS, WS_DEFAULT, /^wss?:\/\//).map((url) => ({ url, ws: null, live: false, lastMsg: 0, backoff: 1_000 })),
      cursor: 0, backstopAt: 0, started: false, stats: { ws: 0, backstop: 0, emitted: 0, dupes: 0 },
    };
  }
  return G.__unipadArcFeed;
}

function ingest(f: Feed, l: RawLog, src: "ws" | "backstop", host: string) {
  const b = Number(BigInt(l.blockNumber || "0x0"));
  if (b > f.cursor) f.cursor = b;
  const id = `${l.transactionHash}:${l.logIndex}`;
  if (f.seen.has(id)) { f.stats.dupes++; return; }
  f.seen.set(id, Date.now());
  if (f.seen.size > 20_000) for (const k of [...f.seen.keys()].slice(0, 5_000)) f.seen.delete(k);
  const p = priceFromSwapLog(l, f.pools, `${src}:${host}`);
  if (!p) return;
  const prev = f.last.get(p.token);
  // Only move forward: a late backstop copy of an older swap must not rewind the price.
  if (prev && (prev.block > p.block || (prev.block === p.block && prev.logIndex >= p.logIndex))) return;
  f.last.set(p.token, { block: p.block, logIndex: p.logIndex, p });
  f.stats[src]++;
  f.stats.emitted++;
  for (const fn of f.listeners) {
    try { fn(p); } catch { /* a listener never breaks the feed */ }
  }
}

function connect(f: Feed, s: Feed["sockets"][number]) {
  if (typeof WebSocket === "undefined") return;
  let ws: WebSocket;
  try { ws = new WebSocket(s.url); } catch { return retry(f, s); }
  s.ws = ws;
  const host = new URL(s.url).host;
  ws.onopen = () => {
    s.lastMsg = Date.now();
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["logs", { address: ARC_V4_POOL_MANAGER, topics: [ARC_V4_SWAP_TOPIC] }] }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_subscribe", params: ["newHeads"] }));
  };
  ws.onmessage = (e) => {
    s.lastMsg = Date.now();
    let m: { id?: number; error?: unknown; params?: { result?: RawLog & { number?: string } } };
    try { m = JSON.parse(String(e.data)); } catch { return; }
    if (m.id === 1) { s.live = !m.error; if (m.error) ws.close(); return; }
    const r = m.params?.result;
    if (!r) return;
    if (r.number && !r.topics) { const n = Number(BigInt(r.number)); if (n > f.cursor) f.cursor = n; s.backoff = 1_000; return; }
    ingest(f, r, "ws", host);
  };
  const down = () => { if (s.ws !== ws) return; s.ws = null; s.live = false; retry(f, s); };
  ws.onclose = down;
  ws.onerror = () => { try { ws.close(); } catch { /* closing */ } };
}
function retry(f: Feed, s: Feed["sockets"][number]) {
  const t = setTimeout(() => connect(f, s), s.backoff);
  (t as unknown as { unref?: () => void }).unref?.();
  s.backoff = Math.min(30_000, s.backoff * 2);
}

const httpHosts = () => list(process.env.ARC_LOG_RPCS, HTTP_DEFAULT, /^https?:\/\//);
async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), cache: "no-store", signal: AbortSignal.timeout(4_000) });
  const j = (await r.json()) as { result?: T; error?: { message?: string } };
  if (j.error || j.result === undefined) throw new Error(j.error?.message || "rpc error");
  return j.result;
}
let backstopRunning = false;
/** Read the blocks since the last backstop and forward the swaps the sockets missed. */
async function backstop(f: Feed) {
  if (backstopRunning || !f.pools.size) return;
  backstopRunning = true;
  try {
    for (const url of httpHosts()) {
      try {
        const head = Number(BigInt(await rpc<string>(url, "eth_blockNumber", [])));
        let from = f.backstopAt ? f.backstopAt + 1 : head - 20;
        if (head - from > BACKSTOP_SPAN * 4) from = head - BACKSTOP_SPAN * 4; // after a long outage, the last ~12 min only
        while (from <= head) {
          const to = Math.min(head, from + BACKSTOP_SPAN - 1);
          const logs = await rpc<RawLog[]>(url, "eth_getLogs", [{ address: ARC_V4_POOL_MANAGER, topics: [ARC_V4_SWAP_TOPIC, [...f.pools.keys()]], fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) }]);
          if (!Array.isArray(logs)) throw new Error("bad getLogs answer");
          for (const l of logs) ingest(f, l, "backstop", new URL(url).host);
          f.backstopAt = to;
          from = to + 1;
        }
        if (head > f.cursor) f.cursor = head;
        return;
      } catch { /* next host */ }
    }
  } finally {
    backstopRunning = false;
  }
}

function start(f: Feed) {
  if (f.started) return;
  f.started = true;
  for (const s of f.sockets) connect(f, s);
  const iv = setInterval(() => {
    const now = Date.now();
    for (const s of f.sockets) if (s.ws && now - s.lastMsg > SILENT_MS) { try { s.ws.close(); } catch { /* reconnects on close */ } }
    void backstop(f);
  }, BACKSTOP_MS);
  (iv as unknown as { unref?: () => void }).unref?.();
}

/** Watch an Arc token's pool. true = the feed prices it (a launcher pool); false = poll it instead. */
export async function arcFeedWatch(token: string): Promise<boolean> {
  if (process.env.ARC_PRICE_FEED === "off") return false;
  const f = feed();
  const t = token.toLowerCase();
  if (f.tokens.has(t)) return f.tokens.get(t) !== null;
  const info = await arcLauncherPoolInfo(t).catch(() => undefined);
  if (info === undefined) return false; // a read failure: ask again next time
  if (!info || info.pm.toLowerCase() !== ARC_V4_POOL_MANAGER) { f.tokens.set(t, null); return false; }
  const id = info.poolId.toLowerCase();
  f.pools.set(id, { token: t, lower: info.lower, upper: info.upper, t0: info.t0 });
  f.tokens.set(t, id);
  start(f);
  return true;
}

export function arcFeedSubscribe(fn: Listener): () => void {
  const f = feed();
  f.listeners.add(fn);
  return () => { f.listeners.delete(fn); };
}

/** The newest pushed print for a token (null = none yet). */
export const arcFeedLast = (token: string): FeedPrice | null => feed().last.get(token.toLowerCase())?.p ?? null;

/** Healthy = at least one socket subscribed and heard from recently. */
export function arcFeedHealthy(): boolean {
  const f = feed();
  const now = Date.now();
  return f.sockets.some((s) => s.live && now - s.lastMsg < SILENT_MS);
}

export function arcFeedStats() {
  const f = feed();
  return { pools: f.pools.size, cursor: f.cursor, healthy: arcFeedHealthy(), sockets: f.sockets.map((s) => ({ host: new URL(s.url).host, live: s.live, silentMs: s.lastMsg ? Date.now() - s.lastMsg : null })), ...f.stats };
}
