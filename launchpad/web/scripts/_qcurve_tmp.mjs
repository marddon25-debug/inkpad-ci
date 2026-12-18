import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ev = await import("../lib/copytrade/pumpEvents.ts");
const R = "https://api.mainnet-beta.solana.com";
const rpc = async (m, p) => { for (let i = 0; i < 4; i++) { try { const j = await (await fetch(R, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) })).json(); if (j.result !== undefined) return j.result; } catch {} await new Promise((r) => setTimeout(r, 700)); } };
const top = await rpc("getSlot", [{ commitment: "confirmed" }]);
const seen = new Map();
for (let s = top - 2; s > top - 60 && seen.size < 6; s--) {
  const b = await rpc("getBlock", [s, { encoding: "json", maxSupportedTransactionVersion: 1, transactionDetails: "full", rewards: false }]);
  if (!b) continue;
  for (const t of b.transactions) {
    if (t.meta.err) continue;
    for (const x of ev.decodeLogs(t.meta.logMessages ?? [])) if (x.venue === "curve" && x.quoteMint && x.quoteMint !== ev.WSOL_MINT) {
      if (!seen.has(x.mint)) { seen.set(x.mint, { quote: x.quoteMint, user: x.user, side: x.side, slot: s, sig: t.transaction.signatures[0] }); console.log(JSON.stringify(seen.get(x.mint)), x.mint); }
    }
  }
}
console.log("scanned to", top - 60, "found", seen.size);
