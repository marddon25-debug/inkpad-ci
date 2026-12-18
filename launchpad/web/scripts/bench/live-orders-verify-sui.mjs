// LIVE (prod, no trades): Sui orders. A throwaway Ed25519 wallet arms a crossed sell limit + stop-loss and a never-firing
// control on the live market; measures place -> triggered; cancels all.
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { register } from "node:module";
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { suiCondAuthMessage, encodeSuiAuth } = await import("../../lib/sui/conditions.ts");
const BASE = process.env.BASE || "https://unipad.club/launchpad";
const [CHAIN, MARKET] = [process.argv[2] || "sui", process.argv[3]];
const kp = new Ed25519Keypair();
const maker = kp.getPublicKey().toSuiAddress();
const exp = Date.now() + 20 * 60_000;
const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(suiCondAuthMessage(maker, CHAIN, exp)));
const H = { "content-type": "application/json", "x-sui-cond-auth": encodeSuiAuth({ maker, chain: CHAIN, exp, signature }), origin: "https://unipad.club" };
const q = await (await fetch(`${BASE}/api/sui/conditions?chain=${CHAIN}&quotes=${MARKET}`)).json();
const p = Object.values(q.quotes ?? {})[0]?.priceUsd;
const base = { chain: CHAIN, action: "place", maker, token: MARKET, symbol: "CHK", amount: "1", slippageBps: 300, durationMs: 3_600_000 };
const orders = [
  { name: "limit sell (crossed)", body: { ...base, side: "sell", kind: "limit", limitPrice: p * 0.5 }, expect: true },
  { name: "stop-loss sell (crossed)", body: { ...base, side: "sell", kind: "stop", limitPrice: p * 2 }, expect: true },
  { name: "control limit buy 0.001x", body: { ...base, side: "buy", kind: "limit", limitPrice: p * 0.001 }, expect: false },
];
const placed = [];
for (const o of orders) { const t = Date.now(); const r = await fetch(`${BASE}/api/sui/conditions`, { method: "POST", headers: H, body: JSON.stringify(o.body) }); const j = await r.json(); placed.push({ ...o, id: j.id, t, err: j.id ? null : JSON.stringify(j).slice(0, 160) }); }
const done = new Map();
for (let i = 0; i < 40 && done.size < 2; i++) {
  await new Promise((r) => setTimeout(r, 250));
  const l = await (await fetch(`${BASE}/api/sui/conditions?chain=${CHAIN}&maker=${maker}`, { headers: H })).json();
  for (const o of [...(l.open || []), ...(l.history || [])]) if (o.status === "triggered" && !done.has(o.id)) done.set(o.id, Date.now());
}
const l = await (await fetch(`${BASE}/api/sui/conditions?chain=${CHAIN}&maker=${maker}`, { headers: H })).json();
const st = new Map([...(l.open || []), ...(l.history || [])].map((o) => [o.id, o.status]));
console.log(CHAIN, "price", p);
for (const o of placed) console.log("  ", (o.expect ? st.get(o.id) === "triggered" : st.get(o.id) === "armed") ? "OK " : "BAD", o.name.padEnd(28), st.get(o.id) ?? o.err, "seen-by-page-poll", done.has(o.id) ? done.get(o.id) - o.t : null, "ms");
for (const o of placed) if (o.id) await fetch(`${BASE}/api/sui/conditions`, { method: "POST", headers: H, body: JSON.stringify({ chain: CHAIN, action: "cancel", maker, id: o.id }) });
process.exit(0);
