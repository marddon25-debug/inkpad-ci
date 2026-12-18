// Before/after trigger-detection latency on live Arc mainnet.
// Reference T0 = first time any observer saw the block that carries a pool's swap (WS logs on 2 hosts + 100 ms blockNumber poll).
// OLD = the shipped watcher: tick every 250 ms, freshQuote cache 400 ms, one extsload(slot0) read per token.
// NEW = WS logs subscription: swap event carries sqrtPriceX96.
import { keccak256, encodeAbiParameters } from "viem";
const DUR = Number(process.argv[2] || 180) * 1000;
const PM = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const HTTP = process.env.HTTP || "https://rpc.blockdaemon.mainnet.arc.io";
const WSS = ["wss://arc-rpc.publicnode.com", "wss://arc.drpc.org"];
const call = async (m, p, u = HTTP) => { const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }), signal: AbortSignal.timeout(4000) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; };
const now = () => performance.now();
// pick the busiest pools of the last ~1000 blocks
const head = parseInt(await call("eth_blockNumber", []), 16);
const logs = await call("eth_getLogs", [{ address: PM, fromBlock: "0x" + (head - 1000).toString(16), toBlock: "0x" + head.toString(16), topics: ["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"] }]);
const cnt = new Map(); for (const l of logs) cnt.set(l.topics[1], (cnt.get(l.topics[1]) || 0) + 1);
const pools = [...cnt].sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0]);
console.log("swaps/1000 blocks", logs.length, "top pools", [...cnt].sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[1]));
const blockSeen = new Map(); // block -> first seen ms
const seeBlock = (n, t) => { if (!blockSeen.has(n)) blockSeen.set(n, t); };
const wsFirst = new Map(); // `${pool}|${block}` -> t
const lastSqrtWs = new Map();
for (const u of WSS) {
  const ws = new WebSocket(u);
  ws.onopen = () => { ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["logs", { address: PM, topics: ["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"] }] })); ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_subscribe", params: ["newHeads"] })); };
  ws.onmessage = (e) => { const t = now(); const m = JSON.parse(e.data); const r = m.params?.result; if (!r) return; if (r.number && !r.topics) { seeBlock(parseInt(r.number, 16), t); return; } const b = parseInt(r.blockNumber, 16); seeBlock(b, t); const k = r.topics[1] + "|" + b; if (!wsFirst.has(k)) wsFirst.set(k, { t, host: u }); };
}
// 100 ms block poll as a third block observer
const pollBlocks = async () => { while (now() < end) { try { seeBlock(parseInt(await call("eth_blockNumber", []), 16), now()); } catch {} await new Promise((r) => setTimeout(r, 100)); } };
// OLD path emulation
const slot = (id) => "0x" + BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 6n]))).toString(16).padStart(64, "0");
const cache = new Map(); const oldSeen = []; const lastSqrt = new Map(); const readMs = [];
const freshQuote = async (p) => { const h = cache.get(p); if (h && now() - h.at < 400) return h.v; const t = now(); const [v, bn] = await Promise.all([call("eth_call", [{ to: PM, data: "0x1e2eaeaf" + slot(p).slice(2) }, "latest"]), call("eth_blockNumber", [])]); readMs.push(now() - t); cache.set(p, { at: now(), v: { s: BigInt(v) & ((1n << 160n) - 1n), b: parseInt(bn, 16) } }); return cache.get(p).v; };
const oldLoop = async () => { while (now() < end) { const t0 = now(); await Promise.all(pools.map(async (p) => { try { const q = await freshQuote(p); const prev = lastSqrt.get(p); if (prev !== undefined && prev !== q.s) oldSeen.push({ p, t: now(), b: q.b }); lastSqrt.set(p, q.s); } catch {} })); const el = now() - t0; await new Promise((r) => setTimeout(r, Math.max(0, 250 - 0) )); } };
const end = now() + DUR;
await Promise.all([pollBlocks(), oldLoop(), new Promise((r) => setTimeout(r, DUR + 2000))]);
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(0) : "-"; };
// NEW: ws arrival vs block first seen (only our watched pools, to compare like for like)
const nw = []; const nwAll = [];
for (const [k, v] of wsFirst) { const [p, b] = k.split("|"); const t0 = blockSeen.get(Number(b)); if (t0 == null) continue; nwAll.push(v.t - t0); if (pools.includes(p)) nw.push(v.t - t0); }
// OLD: each change detection vs the first-seen time of the newest block whose swap in that pool it reflects
const od = [];
for (const s of oldSeen) { let best = null; for (const [k, v] of wsFirst) { const [p, b] = k.split("|"); if (p !== s.p || Number(b) > s.b) continue; const t0 = blockSeen.get(Number(b)); if (t0 == null || t0 > s.t) continue; if (!best || Number(b) > best.b) best = { b: Number(b), t0 }; } if (best) od.push(s.t - best.t0); }
console.log(JSON.stringify({ durationS: DUR / 1000, blocks: blockSeen.size, swapsWs: wsFirst.size, oldReadMs: { p50: pct(readMs, .5), p95: pct(readMs, .95) },
  OLD_detect_ms: { n: od.length, p50: pct(od, .5), p95: pct(od, .95) }, NEW_ws_detect_ms_watched: { n: nw.length, p50: pct(nw, .5), p95: pct(nw, .95) }, NEW_ws_detect_ms_all: { n: nwAll.length, p50: pct(nwAll, .5), p95: pct(nwAll, .95) } }, null, 1));
process.exit(0);
