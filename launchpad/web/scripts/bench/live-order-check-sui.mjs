// Live check on prod (real Upstash, both Fly machines), Sui testnet orders: a throwaway Ed25519 wallet places ONE
// never-firing order on the live market, both machines' Sui watchers must see it, then it is cancelled.
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { register } from "node:module";
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { suiCondAuthMessage, encodeSuiAuth } = await import("../../lib/sui/conditions.ts");
const BASE = "https://starkpad-fun.fly.dev/launchpad";
const MACHINES = ["822040f7705258", "d892d51f13d078"];
const CHAIN = "sui";
const MARKET = process.argv[2];
const kp = new Ed25519Keypair();
const maker = kp.getPublicKey().toSuiAddress();
const exp = Date.now() + 20 * 60_000;
const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(suiCondAuthMessage(maker, CHAIN, exp)));
const H = { "content-type": "application/json", "x-sui-cond-auth": encodeSuiAuth({ maker, chain: CHAIN, exp, signature }), origin: "https://starkpad-fun.fly.dev" };
const stats = async (m) => (await (await fetch(`${BASE}/api/live/stream?stats=1`, { headers: { "fly-force-instance-id": m } })).json()).sui;
const before = await Promise.all(MACHINES.map(stats));
const q = await (await fetch(`${BASE}/api/sui/conditions?chain=${CHAIN}&quotes=${MARKET}`)).json();
const price = Object.values(q.quotes ?? {})[0]?.priceUsd;
console.log("maker", maker, "price", price, "armed before", before.map((s) => s?.armed));
const t0 = Date.now();
const r = await fetch(`${BASE}/api/sui/conditions`, { method: "POST", headers: H, body: JSON.stringify({ chain: CHAIN, action: "place", maker, token: MARKET, symbol: "CHK", side: "sell", kind: "limit", amount: "1", slippageBps: 300, limitPrice: price * 1000, durationMs: 3_600_000 }) });
const placed = await r.json();
console.log("placed", r.status, placed.id ? "ok" : JSON.stringify(placed).slice(0, 200), "in", Date.now() - t0, "ms");
if (!placed.id) process.exit(1);
const seen = {};
for (let i = 0; i < 30 && Object.keys(seen).length < 2; i++) {
  await new Promise((r) => setTimeout(r, 500));
  for (const m of MACHINES) if (!seen[m]) { const s = await stats(m); if ((s?.armed ?? 0) > (before[MACHINES.indexOf(m)]?.armed ?? 0)) seen[m] = Date.now() - t0; }
}
console.log("watcher saw the order (ms after place):", seen);
const c = await (await fetch(`${BASE}/api/sui/conditions`, { method: "POST", headers: H, body: JSON.stringify({ chain: CHAIN, action: "cancel", maker, id: placed.id }) })).json();
console.log("cancelled", c.status);
const after = await Promise.all(MACHINES.map(async (m) => { await new Promise((r) => setTimeout(r, 3_000)); return (await stats(m))?.armed; }));
console.log("armed after cancel", after, "migrated", (await stats(MACHINES[0]))?.migrated);
