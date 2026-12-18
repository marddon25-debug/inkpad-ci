// Live check on prod (real Upstash, both Fly machines): a throwaway wallet places ONE never-firing Arc order
// (sell limit 1000x above the price), both machines' watchers must see it, then it is cancelled and pruned.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { register } from "node:module";
register(new URL("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/scripts/ts-esm-hook.mjs"));
const { conditionAuthMessage } = await import("/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/lib/live/conditionTypes.ts");
const BASE = "https://starkpad-fun.fly.dev/launchpad";
const MACHINES = ["822040f7705258", "d892d51f13d078"];
const TOKEN = "0xd8309816135605eD7d36Af455C78523619692266";
const acct = privateKeyToAccount(generatePrivateKey());
const maker = acct.address.toLowerCase();
const exp = Date.now() + 20 * 60_000;
const auth = Buffer.from(JSON.stringify({ maker, exp, signature: await acct.signMessage({ message: conditionAuthMessage(maker, exp) }) })).toString("base64");
const H = { "content-type": "application/json", "x-cond-auth": auth, origin: "https://starkpad-fun.fly.dev" };
const stats = async (m) => (await (await fetch(`${BASE}/api/live/stream?stats=1`, { headers: { "fly-force-instance-id": m } })).json());
const before = await Promise.all(MACHINES.map(stats));
const q = await (await fetch(`${BASE}/api/live/conditions?quote=${TOKEN}&chain=arc-mainnet`)).json();
const price = q?.quote?.priceUsd;
console.log("maker", maker, "price", price, "wallets before", before.map((s) => s.wallets));
const t0 = Date.now();
const placed = await (await fetch(`${BASE}/api/live/conditions`, { method: "POST", headers: H, body: JSON.stringify({ action: "place", maker, chain: "arc-mainnet", token: TOKEN, symbol: "CHK", side: "sell", kind: "limit", amount: "1", slippageBps: 300, limitPrice: price * 1000, durationMs: 3_600_000 }) })).json();
console.log("placed", placed.id ? "ok" : placed, "in", Date.now() - t0, "ms");
const seen = {};
for (let i = 0; i < 30 && Object.keys(seen).length < 2; i++) {
  await new Promise((r) => setTimeout(r, 500));
  for (const m of MACHINES) if (!seen[m]) { const s = await stats(m); if (s.wallets > before[MACHINES.indexOf(m)].wallets || s.armed > before[MACHINES.indexOf(m)].armed) seen[m] = Date.now() - t0; }
}
console.log("watcher saw the order (ms after place):", seen);
const c = await (await fetch(`${BASE}/api/live/conditions`, { method: "POST", headers: H, body: JSON.stringify({ action: "cancel", maker, chain: "arc-mainnet", id: placed.id }) })).json();
console.log("cancelled", c.status);
const gone = {};
for (let i = 0; i < 40 && Object.keys(gone).length < 2; i++) {
  await new Promise((r) => setTimeout(r, 500));
  for (const m of MACHINES) if (!gone[m]) { const s = await stats(m); if (s.armed <= before[MACHINES.indexOf(m)].armed) gone[m] = Date.now() - t0; }
}
console.log("armed back to before (ms after place):", gone);
const list = await (await fetch(`${BASE}/api/live/conditions?maker=${maker}&chain=arc-mainnet`, { headers: H })).json();
console.log("open after cancel:", list.open?.length, "history:", list.history?.map((o) => o.status));
