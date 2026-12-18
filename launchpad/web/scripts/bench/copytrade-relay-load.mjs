// Copytrade relay at scale, LOCAL ONLY (never production):
//   node scripts/bench/copytrade-relay-load.mjs <server> <clients> <distinctWallets> <eventsPerSec> <seconds>
// Starts a Solana websocket stand-in on :8596 (point the server at it: SOLANA_WS_URL=ws://127.0.0.1:8596
// SOLANA_WS_PUBLIC=off), opens <clients> /api/copytrade/stream tabs that each follow 25 copied + 60 watched
// wallets drawn from <distinctWallets> with a popularity skew (a few traders followed by many), then has the
// stand-in emit pump trades for random followed wallets and measures trade emitted -> tab notified.
import { WebSocketServer } from "ws";
import { Agent, request } from "undici";

const [server, nC, nW, eps, secs] = process.argv.slice(2);
const C = Number(nC), WALLETS = Number(nW), EPS = Number(eps), SECS = Number(secs);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const addr = (i) => { let s = "", n = BigInt(i) * 7919n + 10n ** 30n; while (s.length < 44) { s += B58[Number(n % 58n)]; n = n / 58n + 13n; } return s.slice(0, 44); };
const POOL = Array.from({ length: WALLETS }, (_, i) => addr(i));
// Zipf-ish: wallet k chosen with weight 1/(k+1)^0.8
const W = POOL.map((_, k) => 1 / (k + 1) ** 0.8); const WS = W.reduce((a, b) => a + b, 0);
const pickW = () => { let r = Math.random() * WS; for (let k = 0; k < W.length; k++) { r -= W[k]; if (r <= 0) return POOL[k]; } return POOL[0]; };

// --- Solana websocket stand-in ---
const subs = new Map(); // wallet -> { ws, id }
let subReqs = 0, sockets = 0;
const wss = new WebSocketServer({ port: 8596, host: "127.0.0.1" });
wss.on("connection", (ws) => {
  sockets++;
  ws.on("message", (m) => {
    const q = JSON.parse(String(m));
    if (q.method === "logsSubscribe") { subReqs++; const id = Math.floor(Math.random() * 2 ** 31); const w = q.params[0].mentions[0]; subs.set(w, { ws, id }); ws.send(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: id })); }
    else if (q.method === "logsUnsubscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: true }));
    else ws.send(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: "ok" }));
  });
  ws.on("close", () => { sockets--; for (const [w, s] of subs) if (s.ws === ws) subs.delete(w); });
});
const emitted = new Map(); // sig -> t
let slot = 300_000_000, seq = 0;
function emit(w) {
  const s = subs.get(w);
  if (!s || s.ws.readyState !== 1) return false;
  const sig = `sig${++seq}`.padEnd(88, "x");
  emitted.set(sig, performance.now());
  s.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "logsNotification", params: { subscription: s.id, result: { context: { slot: ++slot }, value: { signature: sig, err: null, logs: ["Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [1]", "Program data: vdt/007mYe5" + "A".repeat(200), "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P success"] } } } }));
  return true;
}

// --- tabs ---
const agent = new Agent({ connections: C + 100, pipelining: 1 });
const lat = []; let deliveries = 0, open = 0, refused = 0, bytes = 0;
const followed = new Set();
const ctrls = [];
const tStart = performance.now();
for (let i = 0; i < C; i++) {
  const ws = new Set(); while (ws.size < 85) ws.add(pickW());
  const list = [...ws]; for (const w of list) followed.add(w);
  const c = new AbortController(); ctrls.push(c);
  const qs = `w=${list.join(",")}&a=${list.slice(25).join(",")}`;
  request(`${server}/launchpad/api/copytrade/stream?${qs}`, { dispatcher: agent, signal: c.signal, bodyTimeout: 0, headersTimeout: 60_000 }).then(async (r) => {
    if (r.statusCode !== 200) { refused++; await r.body.dump(); return; }
    let buf = "", ok = false;
    for await (const ch of r.body) {
      buf += ch; bytes += ch.length;
      let k;
      while ((k = buf.indexOf("\n\n")) >= 0) {
        const ev = buf.slice(0, k); buf = buf.slice(k + 2);
        if (ev.includes("event: ready")) { open++; ok = true; continue; }
        if (ev.includes("event: error")) { refused++; continue; }
        const d = ev.startsWith("data: ") ? ev.slice(6) : null;
        if (!d) continue;
        const sig = d.slice(d.indexOf('"sig":"') + 7, d.indexOf('"sig":"') + 7 + 88);
        const t0 = emitted.get(sig);
        if (t0 !== undefined) { lat.push(performance.now() - t0); deliveries++; }
      }
    }
  }).catch(() => { /* aborted */ });
  if (i % 200 === 199) await new Promise((r) => setTimeout(r, 50)); // ramp ~4k tabs/s, like reconnecting tabs
}
// wait for tabs + upstream subscriptions
const want = followed.size;
for (let t = 0; t < 120 && (open + refused < C || subs.size < Math.min(want, 4_000)); t++) await new Promise((r) => setTimeout(r, 1000));
const connectS = ((performance.now() - tStart) / 1000).toFixed(1);
const stats0 = await fetch(`${server}/launchpad/api/copytrade/stream?stats=1`).then((r) => r.json()).catch(() => null);
const list = [...followed].filter((w) => subs.has(w));
let sent = 0;
const t1 = Date.now();
while (Date.now() - t1 < SECS * 1000) {
  for (let i = 0; i < EPS / 10; i++) if (emit(list[Math.floor(Math.random() * list.length)])) sent++;
  await new Promise((r) => setTimeout(r, 100));
}
await new Promise((r) => setTimeout(r, 3000));
const pct = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]); };
const mem = await fetch(`${server}/launchpad/api/health`).then(() => null).catch(() => null);
console.log(JSON.stringify({ clients: C, open, refused, connectS, distinctFollowed: want, upstreamSockets: sockets, upstreamSubs: subs.size, subRequests: subReqs, eventsSent: sent, deliveries, deliveriesPerEvent: +(deliveries / Math.max(1, sent)).toFixed(1),
  latencyMs: { p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99), max: pct(lat, 1) }, mbReceived: +(bytes / 1e6).toFixed(1), relay: stats0 && { clients: stats0.clients, wallets: stats0.wallets, upstreams: stats0.upstreams?.length, rssMb: stats0.rssMb } }));
for (const c of ctrls) c.abort();
process.exit(0);
