// Load generator for UniPad (local or staging builds ONLY; never point it at production).
//   node scripts/bench/load.mjs mix  <base> <rps> <seconds>      open-loop request mix at a fixed rate
//   node scripts/bench/load.mjs one  <base> <path> <rps> <secs>   one endpoint at a fixed rate
//   node scripts/bench/load.mjs sse  <base> <path> <conns> <secs> hold N event streams open, count events
// Open-loop: requests are sent on schedule whether or not earlier ones answered, so a slow server shows up
// as latency and errors (a closed loop would quietly slow down with it).
import { Agent, request } from "undici";

const [mode, base, a3, a4, a5] = process.argv.slice(2);
const agent = new Agent({ connections: Number(process.env.CONNS || 256), pipelining: 1, keepAliveTimeout: 30_000, connect: { timeout: 10_000 } });
const TOKENS = (process.env.TOKENS || "0xd8309816135605eD7d36Af455C78523619692266,0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62,0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B").split(",");
const USERS = Number(process.env.USERS || 10_000);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const nowS = () => Math.floor(Date.now() / 1000);

// Weights = requests per second one visitor of each page makes (measured in the browser pane on the
// deployed build, 2026-10-29) x the share of visitors on that page (10k mix: home 35%, discover 15%,
// token 30%, swap/stocks/bridge/copytrade 20%). Static JS/CSS is separate (browser-cached after the first view).
const MIX = [
  { w: 0.35 * 0.35, path: () => "/launchpad/api/recent-trades" },
  { w: 0.35 * 0.05, path: () => "/launchpad/api/trending?chain=arc-mainnet" },
  { w: 0.35 * 0.05, path: () => "/launchpad/api/recent-buys?chain=arc-mainnet" },
  { w: 0.35 * 0.05 + 0.15 * 0.1, path: () => "/launchpad/api/discover" },
  { w: 0.35 * 0.004 + 0.15 * 0.004, path: () => "/launchpad" },
  { w: 0.30 * 1.0, rpc: true, path: () => "/launchpad/api/arc/rpc" },
  { w: 0.30 * 0.36, path: () => `/launchpad/api/token/${pick(TOKENS)}/trades?chain=arc-mainnet&since=${nowS() - 60}` },
  { w: 0.30 * 0.14, path: () => `/launchpad/api/token/${pick(TOKENS)}/market?chain=arc-mainnet` },
  { w: 0.30 * 0.1, path: () => `/launchpad/api/live/conditions?quote=${pick(TOKENS)}&chain=arc-mainnet` },
  { w: 0.30 * 0.004, path: () => `/launchpad/token/${pick(TOKENS)}?chain=arc-mainnet` },
  { w: 0.20 * 0.1, path: () => "/launchpad/api/trending?chain=arc-mainnet" },
  { w: 0.20 * 0.004, path: () => "/launchpad/stocks" },
];
const W = MIX.reduce((s, m) => s + m.w, 0);
const RPC_BODIES = [
  () => ({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
  () => ({ jsonrpc: "2.0", id: 2, method: "eth_call", params: [{ to: "0x3600000000000000000000000000000000000000", data: "0x18160ddd" }, "latest"] }),
  // a per-wallet read (balance): unique per visitor, never shareable
  () => ({ jsonrpc: "2.0", id: 3, method: "eth_getBalance", params: ["0x" + Math.floor(Math.random() * 2 ** 48).toString(16).padStart(40, "0"), "latest"] }),
];

const lat = [];
const codes = new Map();
const byPath = new Map();
let inflight = 0, maxInflight = 0;
async function one(path, rpc) {
  const t = performance.now();
  inflight++; maxInflight = Math.max(maxInflight, inflight);
  let code = "ERR";
  try {
    // One of USERS simulated visitors (local builds trust x-real-ip off Fly), so per-IP limits see 10k people, not one.
    const ip = `10.${Math.floor(Math.random() * USERS) >> 8 & 255}.${Math.floor(Math.random() * USERS) & 255}.7`;
    const opts = rpc
      ? { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", "x-real-ip": ip }, body: JSON.stringify(pick(RPC_BODIES)()) }
      : { method: "GET", headers: { "sec-fetch-site": "same-origin", "x-real-ip": ip } };
    const r = await request(base + path, { ...opts, dispatcher: agent, headersTimeout: 20_000, bodyTimeout: 20_000 });
    await r.body.dump();
    code = r.statusCode;
  } catch (e) {
    code = e.code || "ERR";
  }
  inflight--;
  const ms = performance.now() - t;
  lat.push(ms);
  codes.set(code, (codes.get(code) || 0) + 1);
  const k = path.replace(/0x[0-9a-fA-F]{40}/g, "<addr>").replace(/\?.*/, "");
  const b = byPath.get(k) ?? byPath.set(k, []).get(k);
  b.push(ms);
}
const pct = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]); };

async function openLoop(rps, secs, next) {
  const end = Date.now() + secs * 1000;
  const jobs = [];
  const tickMs = 10;
  let sent = 0;
  const t0 = Date.now();
  while (Date.now() < end) {
    const due = Math.floor(((Date.now() - t0) / 1000) * rps);
    while (sent < due) { const { path, rpc } = next(); jobs.push(one(path, rpc)); sent++; }
    await new Promise((r) => setTimeout(r, tickMs));
  }
  await Promise.all(jobs);
  const ok = [...codes].filter(([c]) => c === 200 || c === 304).reduce((s, [, n]) => s + n, 0);
  console.log(JSON.stringify({ rps, secs, sent, ok, okPct: +(100 * ok / sent).toFixed(1), codes: Object.fromEntries(codes), p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99), maxInflight,
    byPath: Object.fromEntries([...byPath].map(([k, v]) => [k, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95) }])) }, null, 1));
}

if (mode === "mix") {
  await openLoop(Number(a3), Number(a4), () => { let r = Math.random() * W; for (const m of MIX) { r -= m.w; if (r <= 0) return { path: m.path(), rpc: !!m.rpc }; } return { path: MIX[0].path() }; });
} else if (mode === "one") {
  await openLoop(Number(a4), Number(a5), () => ({ path: a3.replace("<token>", pick(TOKENS)), rpc: a3.includes("/arc/rpc") }));
} else if (mode === "sse") {
  const n = Number(a4), secs = Number(a5);
  let open = 0, events = 0, failed = 0;
  const ctrls = [];
  const t0 = performance.now();
  const connectMs = [];
  await Promise.all(Array.from({ length: n }, async (_, i) => {
    const c = new AbortController(); ctrls.push(c);
    const t = performance.now();
    try {
      const r = await request(base + a3.replace("<token>", TOKENS[i % TOKENS.length]), { dispatcher: agent, signal: c.signal, headers: { accept: "text/event-stream", "x-real-ip": `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` }, headersTimeout: 30_000, bodyTimeout: 0 });
      if (r.statusCode !== 200) { failed++; await r.body.dump(); return; }
      open++; connectMs.push(performance.now() - t);
      for await (const chunk of r.body) events += (String(chunk).match(/\nevent: /g) || []).length + (String(chunk).startsWith("event: ") ? 1 : 0);
    } catch { if (!c.signal.aborted) failed++; }
  }).concat([new Promise((r) => setTimeout(r, secs * 1000)).then(() => { console.log(JSON.stringify({ conns: n, open, failed, events, connectP50: pct(connectMs, 0.5), connectP95: pct(connectMs, 0.95), rssMb: null, heldS: Math.round((performance.now() - t0) / 1000) })); for (const c of ctrls) c.abort(); })]));
  process.exit(0);
}
process.exit(0);
