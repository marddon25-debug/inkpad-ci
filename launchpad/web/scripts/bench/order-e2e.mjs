// End-to-end watched-order test across TWO server processes ("machines") sharing one KV, LOCAL ONLY:
//   node scripts/bench/order-e2e.mjs <wallets> <ordersPerWallet> <wsMockUrl> <server1> <server2> [token]
// 1. N throwaway wallets sign the order capability and place limit-sell orders a hair above the live price,
//    alternating between the two servers.
// 2. Each wallet opens the live stream (maker + auth) on the OTHER server than the one it placed on.
// 3. The websocket mock broadcasts one PoolManager Swap log that moves the price +10% to both servers at once.
// Measures: emit -> each order's `o` event at its page (p50/p95), and checks every order fired EXACTLY once.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createPublicClient, http, parseAbi, keccak256, encodeAbiParameters } from "viem";
import { Agent, request } from "undici";
import { register } from "node:module";
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { conditionAuthMessage } = await import("../../lib/live/conditionTypes.ts");
const { arcV4Price } = await import("../../lib/arcV4Math.ts");

const [nW, perW, wsMock, s1, s2, tokenArg] = process.argv.slice(2);
const N = Number(nW), K = Number(perW);
const TOKEN = tokenArg || "0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B";
const servers = [s1, s2];
const agent = new Agent({ connections: 512 });
const pub = createPublicClient({ transport: http("https://rpc.blockdaemon.mainnet.arc.io") });
const pct = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]); };

// The token's pool id + live sqrt (to emit a +10% swap in the real layout).
const launchers = ["0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34", "0x39A8F2ca509596e60C10bE200c98a87E4484A52e", "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40"];
const LA = parseAbi(["function poolOf(address) view returns (address)", "function venue() view returns (address)"]);
const VA = parseAbi(["function keyOf(address) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))"]);
let key = null;
for (const l of launchers) {
  const p = await pub.readContract({ address: l, abi: LA, functionName: "poolOf", args: [TOKEN] }).catch(() => null);
  if (!p || /^0x0{40}$/i.test(p)) continue;
  key = await pub.readContract({ address: await pub.readContract({ address: l, abi: LA, functionName: "venue" }), abi: VA, functionName: "keyOf", args: [TOKEN] });
  break;
}
const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
const t0 = key.currency0.toLowerCase() === TOKEN.toLowerCase();
const slot = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, 6n])));
const raw = await pub.readContract({ address: "0x8366a39cc670b4001a1121b8f6a443a643e40951", abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: ["0x" + slot.toString(16).padStart(64, "0")] });
const sqrt = BigInt(raw) & ((1n << 160n) - 1n);
const now = arcV4Price(sqrt, t0);
const up = arcV4Price((sqrt * 105n) / 100n, t0) > now ? (sqrt * 105n) / 100n : (sqrt * 100n) / 105n; // ~+10% price
console.log(JSON.stringify({ token: TOKEN, poolId, t0, priceNow: now, priceEmit: arcV4Price(up, t0) }));

async function call(base, path, method = "GET", body, headers = {}) {
  const r = await request(base + path, { method, dispatcher: agent, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.body.text();
  let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.statusCode, j };
}

// 1. wallets + orders
const wallets = await Promise.all(Array.from({ length: N }, async (_, i) => {
  const acct = privateKeyToAccount(generatePrivateKey());
  const maker = acct.address.toLowerCase();
  const exp = Date.now() + 30 * 60 * 1000;
  const signature = await acct.signMessage({ message: conditionAuthMessage(maker, exp) });
  return { i, maker, ip: `10.9.${i >> 8}.${i & 255}`, auth: Buffer.from(JSON.stringify({ maker, exp, signature })).toString("base64") };
}));
const placeStart = Date.now();
const placed = [];
let refused = 0;
for (let b = 0; b < wallets.length; b += 25) {
  await Promise.all(wallets.slice(b, b + 25).map(async (w) => {
    for (let k = 0; k < K; k++) {
      const r = await call(servers[w.i % 2], "/launchpad/api/live/conditions", "POST", { action: "place", maker: w.maker, chain: "arc-mainnet", token: TOKEN, symbol: "E2E", side: "sell", kind: "limit", amount: "1", slippageBps: 300, limitPrice: now * (1.0005 + k * 0.0001), durationMs: 3_600_000 }, { "x-cond-auth": w.auth, "x-real-ip": w.ip });
      if (r.status === 200 && r.j?.id) placed.push({ id: r.j.id, maker: w.maker }); else { refused++; if (refused < 4) console.log("place refused", r.status, JSON.stringify(r.j).slice(0, 200)); }
    }
  }));
}
console.log(JSON.stringify({ placed: placed.length, refused, placeMs: Date.now() - placeStart }));

// 2. streams on the OTHER server
const got = new Map(); // order id -> first `o` triggered time
const dupEvents = new Map();
const ctrls = [];
let ready = 0;
await Promise.all(wallets.map(async (w) => {
  const c = new AbortController(); ctrls.push(c);
  const qs = new URLSearchParams({ chain: "arc-mainnet", tokens: TOKEN.toLowerCase(), maker: w.maker, auth: w.auth });
  const r = await request(servers[(w.i + 1) % 2] + "/launchpad/api/live/stream?" + qs, { dispatcher: agent, signal: c.signal, headers: { "x-real-ip": w.ip }, bodyTimeout: 0 });
  if (r.statusCode !== 200) { console.log("stream refused", r.statusCode, await r.body.text()); return; }
  ready++;
  (async () => {
    let buf = "";
    try {
      for await (const chunk of r.body) {
        buf += String(chunk);
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2);
          if (!ev.startsWith("event: o")) continue;
          const o = JSON.parse(ev.split("\ndata: ")[1]);
          if (o.status !== "triggered") continue;
          if (got.has(o.id)) dupEvents.set(o.id, (dupEvents.get(o.id) || 0) + 1);
          else got.set(o.id, Date.now());
        }
      }
    } catch { /* aborted */ }
  })();
}));
console.log(JSON.stringify({ streams: ready }));
// let both watchers sync their mirrors (1 s revs poll) before the swap
await new Promise((r) => setTimeout(r, 3_000));

// 3. one swap, to both servers at once
const e = await (await fetch(wsMock + "/emit", { method: "POST", body: JSON.stringify({ poolId, sqrt: up.toString() }) })).json();
await new Promise((r) => setTimeout(r, 6_000));
const lat = [...got.values()].map((t) => t - e.at);
const stats = await Promise.all(servers.map(async (s) => (await call(s, "/launchpad/api/live/stream?stats=1")).j));
// every order in KV: fired exactly once?
const statuses = {};
for (const w of wallets) {
  const r = await call(servers[0], `/launchpad/api/live/conditions?maker=${w.maker}&chain=arc-mainnet`, "GET", undefined, { "x-cond-auth": w.auth, "x-real-ip": w.ip });
  for (const o of r.j.open || []) statuses[o.status] = (statuses[o.status] || 0) + 1;
  for (const o of r.j.history || []) statuses[o.status] = (statuses[o.status] || 0) + 1;
}
console.log(JSON.stringify({
  emitSockets: e.sockets, orders: placed.length, deliveredToPage: got.size, duplicateEvents: dupEvents.size,
  emitToPageMs: { p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: pct(lat, 1) },
  firedPerServer: stats.map((s) => s.triggered), firedTotal: stats.reduce((a, s) => a + s.triggered, 0),
  serverFireMs: stats.map((s) => s.fireMs), kvStatuses: statuses,
}, null, 1));
for (const c of ctrls) c.abort();
// clean up: cancel everything left
process.exit(0);
