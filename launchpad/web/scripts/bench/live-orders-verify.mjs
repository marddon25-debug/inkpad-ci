// LIVE verification (prod, no trades, no funds): per chain, a throwaway wallet opens the live stream, then arms orders whose
// trigger is ALREADY crossed at the live price (so the real watcher fires them on its next price read) plus one that can
// never fire. Measures place -> triggered event on the page. Cancels everything at the end.
//   node scripts/bench/live-orders-verify.mjs <chain> <token>
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { register } from "node:module";
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { conditionAuthMessage } = await import("../../lib/live/conditionTypes.ts");
const BASE = process.env.BASE || "https://unipad.club/launchpad";
const [chain, token] = process.argv.slice(2);
const acct = privateKeyToAccount(generatePrivateKey());
const maker = acct.address.toLowerCase();
const exp = Date.now() + 20 * 60_000;
const auth = Buffer.from(JSON.stringify({ maker, exp, signature: await acct.signMessage({ message: conditionAuthMessage(maker, exp) }) })).toString("base64");
const H = { "content-type": "application/json", "x-cond-auth": auth, origin: "https://unipad.club" };
const q = await (await fetch(`${BASE}/api/live/conditions?quote=${token}&chain=${chain}`)).json();
const p = q?.quote?.priceUsd, mc = q?.quote?.mcapUsd;
if (!(p > 0)) { console.log(JSON.stringify({ chain, error: "no watcher price", q })); process.exit(0); }
// stream first, so the trigger events are timed as a page sees them
const fired = new Map();
const ctl = new AbortController();
const qs = new URLSearchParams({ chain, tokens: token.toLowerCase(), maker, auth });
const sr = await fetch(`${BASE}/api/live/stream?${qs}`, { signal: ctl.signal });
const streamOk = sr.status === 200;
(async () => { if (!streamOk) return; let buf = ""; const dec = new TextDecoder(); try { for await (const ch of sr.body) { buf += dec.decode(ch); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const ev = buf.slice(0, i); buf = buf.slice(i + 2); if (!ev.startsWith("event: o")) continue; const o = JSON.parse(ev.split("\ndata: ")[1]); if (o.status === "triggered" && !fired.has(o.id)) fired.set(o.id, { at: Date.now(), reason: o.reason }); } } } catch {} })();
await new Promise((r) => setTimeout(r, 800));
const base = { maker, chain, token, symbol: "CHK", amount: "1", slippageBps: 300, durationMs: 3_600_000 };
const orders = [
  { name: "limit sell (fires: price >= 0.5x)", body: { ...base, side: "sell", kind: "limit", limitPrice: p * 0.5 }, expect: true },
  { name: "limit buy (fires: price <= 2x)", body: { ...base, side: "buy", kind: "limit", limitPrice: p * 2 }, expect: true },
  { name: "stop-loss sell (fires: price <= 2x)", body: { ...base, side: "sell", kind: "stop", limitPrice: p * 2 }, expect: true },
  { name: "TP/SL bracket, TP side (fires: >= 0.5x)", body: { ...base, side: "sell", kind: "bracket", tpPrice: p * 0.5, slPrice: p * 0.4 }, expect: true },
  { name: "TP/SL bracket, SL side (fires: <= 2x)", body: { ...base, side: "sell", kind: "bracket", tpPrice: p * 3, slPrice: p * 2 }, expect: true },
  { name: "mcap stop-loss (fires: mcap <= 2x)", body: { ...base, side: "sell", kind: "stop", basis: "mcap", limitPrice: mc * 2 }, expect: true, skip: !(mc > 0) },
  { name: "control limit buy at 0.001x (never)", body: { ...base, side: "buy", kind: "limit", limitPrice: p * 0.001 }, expect: false },
];
const placed = [];
// ONLY=<n>: place just that one order (index into `orders`), e.g. the single-order latency check.
const only = process.env.ONLY != null ? [orders[Number(process.env.ONLY)]] : orders;
for (const o of only) {
  if (o.skip) continue;
  const t = Date.now();
  const r = await fetch(`${BASE}/api/live/conditions`, { method: "POST", headers: H, body: JSON.stringify({ action: "place", ...o.body }) });
  const j = await r.json();
  placed.push({ ...o, id: j.id, placedAt: t, placeMs: Date.now() - t, status: r.status, err: j.id ? null : JSON.stringify(j).slice(0, 120) });
}
await new Promise((r) => setTimeout(r, 6_000));
const list = await (await fetch(`${BASE}/api/live/conditions?maker=${maker}&chain=${chain}`, { headers: H })).json();
const byId = new Map([...(list.open || []), ...(list.history || [])].map((o) => [o.id, o]));
const rows = placed.map((o) => {
  const s = byId.get(o.id);
  const f = fired.get(o.id);
  return { order: o.name, placeHttp: o.status, placeMs: o.placeMs, status: s?.status ?? o.err, toPageMs: f ? f.at - o.placedAt : null, serverMs: s?.triggeredAt ? s.triggeredAt - o.placedAt : null, ok: o.expect ? s?.status === "triggered" : s?.status === "armed" };
});
for (const o of placed) if (o.id) await fetch(`${BASE}/api/live/conditions`, { method: "POST", headers: H, body: JSON.stringify({ action: "cancel", maker, chain, id: o.id }) });
ctl.abort();
console.log(JSON.stringify({ chain, token, priceUsd: p, stream: streamOk, rows }, null, 1));
process.exit(0);
