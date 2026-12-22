// CI only. Times the trades API on a token with thousands of trades and writes what it listed, so the workflow can
// compare the store-off (Vercel) answer with the always-on one.   node ci/inkpad-scale.mjs <label> <token> <made> [wallets]
import fs from "node:fs";
const [label, token, madeS, walletsS] = process.argv.slice(2);
const made = Number(madeS);
const BASE = process.env.E2E_BASE || "http://127.0.0.1:3112/launchpad";
const WAIT = Number(process.env.SCALE_WAIT_MS || 0); // always-on mode: how long the indexer may take to catch up
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async () => { const t = Date.now(); const r = await fetch(`${BASE}/api/token/${token}/trades?chain=ink-mainnet`); const text = await r.text(); let d = {}; try { d = JSON.parse(text); } catch {} return { ms: Date.now() - t, n: Array.isArray(d.trades) ? d.trades.length : -1, d, bytes: text.length, status: r.status }; };
const first = await get();
console.log(`SPEED [${label}] trades API, first request on a fresh server: ${first.ms} ms, ${first.n} trades, ${Math.round(first.bytes / 1024)} KB`);
let last = first; const t0 = Date.now();
while (last.n < made && Date.now() - t0 < WAIT) { await sleep(3000); last = await get(); }
if (WAIT) console.log(`NOTE [${label}] full list after ${Math.round((Date.now() - t0) / 1000)} s`);
await sleep(1500);
const again = await get();
console.log(`SPEED [${label}] trades API, repeat request: ${again.ms} ms, ${again.n} trades`);
const list = again.n >= last.n ? again.d.trades : last.d.trades;
const volume = (list || []).reduce((s, t) => s + Number(t.baseAmount || 0), 0);
const distinct = new Set((list || []).map((t) => `${t.txHash}|${t.side}|${t.tokenAmount}`)).size;
const ok = (list || []).length === made && distinct === made;
console.log(`${ok ? "PASS" : "FAIL"} [${label}] lists every trade once (${(list || []).length} listed, ${distinct} distinct, ${made} made), volume ${volume.toPrecision(10)} base`);
// (trades made by several wallets: each is listed under the wallet that made it)
const wallets = Number(walletsS || 0), named = new Set((list || []).map((t) => String(t.trader).toLowerCase())).size;
if (wallets) console.log(`${named === wallets ? "PASS" : "FAIL"} [${label}] the trades are listed under the ${wallets} wallets that made them (${named})`);
// a server that has just started must not keep a visitor waiting for a long history (18 s before 2026-12-22)
const quick = !!WAIT || first.ms <= 6000;
if (!WAIT) console.log(`${quick ? "PASS" : "FAIL"} [${label}] the first request took ${first.ms} ms (limit 6,000)`);
// what the FIRST request alone gave: on a serverless host that is what a visitor gets. An always-on host starts reading a
// token when it is first asked for, so there the list may still be short, but then it must say so (the page shows "Syncing").
const said = !WAIT || first.n === made || first.d?.syncing === true;
if (WAIT) console.log(`${said ? "PASS" : "FAIL"} [${label}] the first request had ${first.n} of ${made}${first.n === made ? "" : first.d?.syncing === true ? " and said it was still reading" : " and did not say it was still reading"}`);
else console.log(`${first.n === made ? "PASS" : "FAIL"} [${label}] the first request already had the full list (${first.n} of ${made})`);
const keys = (list || []).map((t) => `${t.txHash}|${t.baseAmount}|${t.tokenAmount}`);
fs.writeFileSync(`${process.env.RUNNER_TEMP || "/tmp"}/ink-scale-${label}.json`, JSON.stringify({ n: (list || []).length, volume, firstMs: first.ms, firstN: first.n, keys }));
// always-on mode: name the trades the store-off list has and this one does not (which transaction, where in it)
if (label.startsWith("on-")) {
  try {
    const off = JSON.parse(fs.readFileSync(`${process.env.RUNNER_TEMP || "/tmp"}/ink-scale-off-${label.slice(3)}.json`, "utf8")).keys || [];
    const have = new Set(keys); const txs = [...new Set(off.map((k) => k.split("|")[0]))]; const per = {};
    off.forEach((k) => { if (!have.has(k)) { const tx = k.split("|")[0]; (per[tx] ||= []).push(k.split("|")[1]); } });
    for (const [tx, v] of Object.entries(per)) console.log(`MISSING [${label}] ${v.length} of the trades in transaction #${txs.indexOf(tx) + 1} of ${txs.length} (${tx.slice(0, 12)}): base amounts ${v.slice(0, 4).join(", ")}${v.length > 4 ? " ... " + v[v.length - 1] : ""}`);
    const sample = (list || []).slice(0, 2).map((t) => JSON.stringify(t).slice(0, 260));
    if (Object.keys(per).length) console.log(`SAMPLE [${label}] ${sample.join(" ; ")}`);
  } catch (e) { console.log(`NOTE [${label}] no store-off list to compare with (${e.message})`); }
}
process.exit(ok && said && quick && (!wallets || named === wallets) && (WAIT || first.n === made) ? 0 : 1);
