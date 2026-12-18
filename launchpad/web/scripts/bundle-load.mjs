// LOCAL LOAD TEST for many bundlers at once (owner 2026-10-30: "make sure it has the capacity to deal with lots of
// bundlers from users"). Not a *.test.mjs: run it on purpose, alone (16 GB machine):
//
//   node --experimental-strip-types scripts/bundle-load.mjs [--users 1,10,50] [--wallets 300] [--window-ms 60000]
//        [--latency-ms 25] [--mode gated,ungated]
//
// What runs: a local HTTP server doing what app/api/arc/rpc/route.ts does - the per-IP sliding-window limit of 600
// items/min (each batch item counted, charged until the refusal, like the route), the 100-item batch cap, and the REAL
// read proxy (lib/server/arcRpcProxy.ts createArcRpcProxy, 400 ms read coalescing) in front of a fake upstream with
// `--latency-ms` per call. N users (distinct x-real-ip) each run a 300-wallet bundle's read pattern at the same moment:
//   Recover   400 wallets' balances + 300 approvals, multicall'd (READ_BATCH_BYTES 4096 -> ~110 balance / ~60 allowance
//             calls per eth_call), then
//   Trade     300 pending nonces + the native balances (multicall) + the receipt watcher (head polls + one
//             receipt each), in JSON-RPC batches of <= 100 (the engine's viem batch), plus
//   Refresh   the dashboard's 5 s balance/approval re-read for the rest of the run.
// "gated"   = what ships (lib/client/bundle/rpcGate.ts): 480/min per user through lib/bundle/rateGate.ts; a read that
//             would wait > 1.5 s for budget is OFFLOADED at once to the next endpoint (Arc's public RPCs), unsent here;
// "queued"  = the same gate with no offload (every read waits its turn on the proxy);
// "ungated" = the engine before it (all at once; a refused batch is a SPILL: the proxy charged it, then the transport
//             retried it and fell over to the public endpoints anyway).
import http from "node:http";
import { performance } from "node:perf_hooks";

const { createRateGate, gatedFetch, OVERFLOW_STATUS } = await import("../lib/bundle/rateGate.ts");
const { createArcRpcProxy } = await import("../lib/server/arcRpcProxy.ts");

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const USERS = arg("users", "1,10,50").split(",").map(Number);
const WALLETS = Number(arg("wallets", "300"));
const WINDOW = Number(arg("window-ms", "60000"));
const LATENCY = Number(arg("latency-ms", "25"));
const MODES = arg("mode", "gated,queued,ungated").split(",");
const LIMIT = 600, BUDGET = 480, BATCH = 100;

// ── the fake upstream (what the keyed Arc RPC answers) ──
let upstreamCalls = 0;
const head = { n: 0x1414000 };
const upstreamFetch = async (_url, init) => {
  upstreamCalls++;
  const q = JSON.parse(init.body);
  await new Promise((r) => setTimeout(r, LATENCY));
  const result = q.method === "eth_chainId" ? "0x13b2"
    : q.method === "eth_getBlockByNumber" ? { number: `0x${head.n.toString(16)}`, hash: `0x${"ab".repeat(32)}`, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` }
    : q.method === "eth_blockNumber" ? `0x${head.n.toString(16)}`
    : q.method === "eth_getTransactionReceipt" ? null
    : "0x0";
  return Response.json({ jsonrpc: "2.0", id: q.id, result });
};
setInterval(() => { head.n++; }, 500).unref(); // Arc ~0.5 s blocks

// ── the route: limiter + batch cap + the real proxy ──
const proxy = createArcRpcProxy({ url: "https://upstream.invalid/key", fetchImpl: upstreamFetch, readCacheMs: 400 });
const hits = new Map();
const rateLimit = (key) => {
  const now = Date.now();
  const arr = (hits.get(key) ?? []).filter((t) => now - t < WINDOW);
  if (arr.length >= LIMIT) { hits.set(key, arr); return false; }
  arr.push(now); hits.set(key, arr); return true;
};
const srvStat = { requests: 0, items: 0, refusedReq: 0, lat: [] };
const server = http.createServer(async (req, res) => {
  const t0 = performance.now();
  let body = ""; for await (const c of req) body += c;
  const ip = req.headers["x-real-ip"];
  const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); srvStat.lat.push(performance.now() - t0); };
  srvStat.requests++;
  const q = JSON.parse(body);
  const refuse = () => { srvStat.refusedReq++; send(429, { jsonrpc: "2.0", id: null, error: { code: -32005, message: "Too many Arc RPC requests. Retry later." } }); };
  if (!rateLimit(`arc-rpc:${ip}`)) return refuse();
  if (Array.isArray(q)) {
    if (!q.length || q.length > 100) return send(400, { error: "batch" });
    for (let i = 1; i < q.length; i++) if (!rateLimit(`arc-rpc:${ip}`)) return refuse();
    srvStat.items += q.length;
    const out = await Promise.all(q.map((it) => proxy.request(it).catch((e) => ({ jsonrpc: "2.0", id: it.id, error: { code: e.code ?? -32603, message: e.message } }))));
    return send(200, out);
  }
  srvStat.items++;
  try { send(200, await proxy.request(q)); } catch (e) { send(e.status ?? 503, { jsonrpc: "2.0", id: q.id, error: { code: e.code, message: e.message } }); }
});
server.keepAliveTimeout = 30_000;
await new Promise((r) => server.listen({ port: 0, host: "127.0.0.1", backlog: 4096 }, r));
const URL_ = `http://127.0.0.1:${server.address().port}/`;

// ── one user's bundle read pattern, as JSON-RPC batches ──
const hex = (i, n = 40) => `0x${i.toString(16).padStart(n, "0")}`;
const MC = "0xcA11bde05977b3631167028862bE2a173976CA11";
let rid = 0;
const call = () => ({ jsonrpc: "2.0", id: ++rid, method: "eth_call", params: [{ to: MC, data: "0x" + "00".repeat(200) }, "latest"] });
const nonce = (u, i) => ({ jsonrpc: "2.0", id: ++rid, method: "eth_getTransactionCount", params: [hex(u * 10_000 + i), "pending"] });
const blockNo = () => ({ jsonrpc: "2.0", id: ++rid, method: "eth_blockNumber", params: [] });
const receipt = (u, i) => ({ jsonrpc: "2.0", id: ++rid, method: "eth_getTransactionReceipt", params: [hex(u * 10_000 + i, 64)] });
const chunks = (list) => { const out = []; for (let i = 0; i < list.length; i += BATCH) out.push(list.slice(i, i + BATCH)); return out; };
function phases(u, w) {
  const bal = Math.ceil(((w + 100) * 2) / 110), allow = Math.ceil((w * 2) / 60), mcBal = Math.ceil(w / 110);
  return {
    recover: chunks(Array.from({ length: bal + allow }, call)),
    trade: chunks([...Array.from({ length: w }, (_, i) => nonce(u, i)), ...Array.from({ length: mcBal }, call)]),
    receipts: chunks([...Array.from({ length: 20 }, blockNo), ...Array.from({ length: w }, (_, i) => receipt(u, i))]),
    refresh: chunks(Array.from({ length: Math.ceil((w * 2) / 110) + allow }, call)),
  };
}

const LOCAL_SOCKETS = 64;
const sockets = { open: 0, waiters: [] };
async function runUser(u, mode) {
  const ip = `10.0.${(u >> 8) & 255}.${u & 255}`;
  // a browser keeps at most 6 HTTP/1.1 connections per origin: the same here. All users together share LOCAL_SOCKETS
  // (this Mac's listen queue is 128; a real deployment has many machines' worth) - it only paces connects, not budgets.
  let open = 0; const waiters = [];
  const raw = async (input, init) => {
    if (open >= 6) await new Promise((r) => waiters.push(r));
    open++;
    if (sockets.open >= LOCAL_SOCKETS) await new Promise((r) => sockets.waiters.push(r));
    sockets.open++;
    try { const r = await fetch(input, { ...init, headers: { ...init.headers, "x-real-ip": ip } }); const b = await r.arrayBuffer(); return new Response(b, { status: r.status, headers: r.headers }); }
    finally { sockets.open--; sockets.waiters.shift()?.(); open--; waiters.shift()?.(); }
  };
  const gate = createRateGate({ perWindow: BUDGET, windowMs: WINDOW, maxCost: BATCH });
  const f = mode === "ungated" ? raw : gatedFetch(gate, raw, 3, undefined, undefined, mode === "gated" ? 1_500 : undefined);
  const st = { items: 0, spilled: 0, offloaded: 0, req: 0 };
  const post = async (batch) => {
    st.req++; st.items += batch.length;
    const r = await f(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(batch) });
    if (r.status === 429) st.spilled += batch.length; // refused by the proxy: the transport now fails over anyway
    if (r.status === OVERFLOW_STATUS) st.offloaded += batch.length; // never sent: straight to the next endpoint
    await r.arrayBuffer();
  };
  const p = phases(u, WALLETS);
  const t0 = performance.now();
  await Promise.all(p.recover.map(post));
  const tRecover = performance.now() - t0;
  await Promise.all([...p.trade, ...p.receipts].map(post));
  const tTrade = performance.now() - t0;
  // one more balance refresh, as the 5 s loop would add during the run
  await Promise.all(p.refresh.map(post));
  const tAll = performance.now() - t0;
  // the REST of the page on the same IP (wagmi balance / allowance / quote polls, ungated): 30 single reads right after
  let pageRefused = 0;
  await Promise.all(Array.from({ length: 30 }, async () => {
    const r = await raw(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(blockNo()) });
    if (r.status === 429) pageRefused++;
    await r.arrayBuffer();
  }));
  return { ...st, tRecover, tTrade, tAll, pageRefused, waits: gate.stats().waits };
}

const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };
const fmtS = (ms) => `${(ms / 1000).toFixed(1)}s`;
console.log(`bundle load: ${WALLETS} wallets/user · proxy ${LIMIT} items/IP/${WINDOW / 1000}s · gate ${BUDGET} · upstream ${LATENCY} ms`);
for (const mode of MODES) for (const n of USERS) {
  hits.clear(); upstreamCalls = 0; Object.assign(srvStat, { requests: 0, items: 0, refusedReq: 0, lat: [] });
  const t0 = performance.now();
  const rs = await Promise.all(Array.from({ length: n }, (_, u) => runUser(u + 1, mode)));
  const wall = performance.now() - t0;
  const items = rs.reduce((a, r) => a + r.items, 0), spilled = rs.reduce((a, r) => a + r.spilled, 0), offloaded = rs.reduce((a, r) => a + r.offloaded, 0);
  console.log(JSON.stringify({
    mode, users: n, itemsPerUser: rs[0].items, requestsPerUser: rs[0].req,
    refusedRequests: srvStat.refusedReq, pageReadsRefusedPct: +((100 * rs.reduce((a, r) => a + r.pageRefused, 0)) / (30 * n)).toFixed(1), spilledItems: spilled, spilledPct: +((100 * spilled) / items).toFixed(1), offloadedPct: +((100 * offloaded) / items).toFixed(1), proxyItemsServed: srvStat.items,
    recoverP50: fmtS(pct(rs.map((r) => r.tRecover), 0.5)), tradeP50: fmtS(pct(rs.map((r) => r.tTrade), 0.5)),
    doneP50: fmtS(pct(rs.map((r) => r.tAll), 0.5)), doneP95: fmtS(pct(rs.map((r) => r.tAll), 0.95)), wall: fmtS(wall),
    serverItemsPerSec: Math.round(srvStat.items / (wall / 1000)), upstreamCalls, serverLatP95ms: Math.round(pct(srvStat.lat, 0.95)),
  }));
}
server.close();
process.exit(0);
