import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ev = await import("../lib/copytrade/pumpEvents.ts");
const R = "https://api.mainnet-beta.solana.com";
const rpc = async (m, p) => { for (let i = 0; i < 5; i++) { try { const j = await (await fetch(R, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) })).json(); if (j.result !== undefined) return j.result; } catch {} await new Promise((r) => setTimeout(r, 800)); } };
const T = process.argv[2];
const sigs = (await rpc("getSignaturesForAddress", [T, { limit: 1000 }])).filter((s) => !s.err);
let n = 0;
for (const s of sigs) {
  const t = await rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1 }]); if (!t) continue;
  if (t.transaction.message.accountKeys[0] !== T) continue;
  const tr = ev.tradesBy(T, t.meta.logMessages ?? []);
  for (const x of tr) if (x.quoteMint && x.quoteMint !== ev.WSOL_MINT || (x.venue === "amm")) { const usdc = (t.meta.postTokenBalances || []).some((b) => b.mint.startsWith("EPjF")); if (x.venue === "curve" || usdc) { console.log(s.slot, s.signature, x.venue, x.side, "quote", x.quoteMint, "mint", x.mint, "pool", x.pool, "amt", String(x.solAmount), "res", String(x.reservesAfter.quote), String(x.reservesAfter.base), "usdcInTx", usdc); n++; } }
  if (n >= 4) break;
}
