#!/usr/bin/env node
// wallet-bridge.mjs: forge (and cast) send through the OWNER'S BROWSER WALLET, one confirmation per
// transaction, with no key anywhere on this machine.
//
// forge runs `--unlocked --sender <wallet>` against http://127.0.0.1:PORT/rpc/TOKEN. Every
// eth_sendTransaction is handed to the page at http://127.0.0.1:PORT/TOKEN/ (open it in the browser
// that holds the wallet), which asks the wallet to send it and returns the hash to forge. Every other
// JSON-RPC call is forwarded to UPSTREAM. forge 1.7.1's own --browser page handles one transaction per
// page load (its pending request is never cleared), which is why this exists.
//
//   UPSTREAM=https://arb1.arbitrum.io/rpc CHAIN_ID=42161 LABEL="Arbitrum One" \
//   EXPLORER=https://arbiscan.io node wallet-bridge.mjs
//
// It prints `BRIDGE_RPC=` and `BRIDGE_PAGE=` lines. Bound to 127.0.0.1 and behind a random token, so
// no web page can reach it; a send must come FROM the connected wallet, and the page refuses to send a
// transaction whose nonce is not the wallet's next one (forge predicts contract addresses from it).
// GET /TOKEN/api/status answers {account, chainId, sent, pending} for the deploy script.
import http from "node:http";
import crypto from "node:crypto";

const UPSTREAM = process.env.UPSTREAM;
const CHAIN_ID = Number(process.env.CHAIN_ID);
const PORT = Number(process.env.PORT ?? 8588);
const TOKEN = process.env.TOKEN ?? crypto.randomBytes(16).toString("hex");
const LABEL = process.env.LABEL ?? `chain ${CHAIN_ID}`;
const EXPLORER = (process.env.EXPLORER ?? "").replace(/\/$/, "");
const EXPECT = (process.env.EXPECT_ACCOUNT ?? "").toLowerCase();
if (!UPSTREAM || !/^https?:\/\//.test(UPSTREAM) || !Number.isInteger(CHAIN_ID) || CHAIN_ID <= 0) {
  console.error("UPSTREAM (http URL) and CHAIN_ID are required");
  process.exit(2);
}

let account = null;
let seq = 0;
const items = []; // {id, tx, state: queued|handed|sent|failed, hash, error, resolve}
let waiters = [];

const log = (...a) => console.log(new Date().toISOString(), ...a);
const send = (res, code, body, type = "application/json") => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
};
const readBody = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
};
const upstream = async (payload) => {
  const r = await fetch(UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return r.json();
};
const nextQueued = () => items.find((i) => i.state === "queued");
function flush() {
  while (waiters.length && nextQueued()) {
    const item = nextQueued();
    item.state = "handed";
    const w = waiters.shift();
    clearTimeout(w.timer);
    send(w.res, 200, { id: item.id, tx: item.tx });
  }
}

async function handleRpc(payload) {
  if (Array.isArray(payload)) return Promise.all(payload.map(handleRpc));
  const { id, method, params } = payload ?? {};
  const fail = (message) => ({ jsonrpc: "2.0", id, error: { code: -32000, message } });
  if (method === "eth_sendTransaction") {
    const tx = params?.[0] ?? {};
    if (!account) return fail("no wallet is connected on the bridge page");
    if (String(tx.from ?? "").toLowerCase() !== account.toLowerCase()) return fail(`from ${tx.from} is not the connected wallet ${account}`);
    const item = { id: ++seq, tx, state: "queued" };
    items.push(item);
    log(`queued #${item.id} ${tx.to ? `call ${tx.to}` : "create"} nonce ${Number(tx.nonce)}`);
    const out = await new Promise((resolve) => { item.resolve = resolve; flush(); });
    return out.hash ? { jsonrpc: "2.0", id, result: out.hash } : fail(out.error);
  }
  if (method === "eth_accounts" || method === "eth_requestAccounts") return { jsonrpc: "2.0", id, result: account ? [account] : [] };
  return upstream(payload);
}

const PAGE = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pad deploy - wallet</title><style>
:root{--bg:#0b1220;--card:#121b2e;--line:#22314d;--fg:#e6edf7;--mut:#93a4c0;--ok:#39d98a;--warn:#f5b84a;--bad:#ff6b6b;--acc:#6aa9ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:760px;margin:0 auto;padding:28px 16px}h1{font-size:20px;margin:0 0 4px}p{margin:6px 0;color:var(--mut)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:14px 0}
button{background:var(--acc);color:#061022;border:0;border-radius:8px;padding:10px 16px;font-weight:600;font-size:15px;cursor:pointer}
button:disabled{opacity:.5;cursor:default}select{background:#0e1628;color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:9px;font-size:15px}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.mono{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-all}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}ol{padding-left:22px;margin:6px 0}li{margin:4px 0}a{color:var(--acc)}
</style></head><body><main>
<h1>Pad deploy on __LABEL__</h1><p>Your browser wallet signs every transaction. Keep this tab open until the deploy says it is done.</p>
<div class="card"><div class="row"><select id="pick"><option value="" data-ph>Looking for wallets...</option></select><button id="connect" disabled>Connect</button></div>
<p id="who"></p></div>
<div class="card"><strong id="now">Waiting for the wallet.</strong><p id="detail"></p></div>
<div class="card"><strong>Sent</strong><ol id="sent"></ol></div>
</main><script>
const BASE = location.pathname.replace(/\/$/, "");
const CHAIN = __CHAIN__, EXPLORER = "__EXPLORER__";
const wallets = new Map(); let wallet = null, account = null;
const $ = (id) => document.getElementById(id);
const hex = (n) => "0x" + BigInt(n).toString(16);
window.addEventListener("eip6963:announceProvider", (e) => {
  const { info, provider } = e.detail; if (wallets.has(info.uuid)) return; wallets.set(info.uuid, { info, provider });
  const pick = $("pick"); pick.querySelectorAll("option[data-ph]").forEach((x) => x.remove());
  const o = document.createElement("option"); o.value = info.uuid; o.textContent = info.name; pick.appendChild(o);
  if (/brave/i.test(info.name) || !wallets.has(pick.value)) pick.value = info.uuid; $("connect").disabled = false;
});
window.dispatchEvent(new Event("eip6963:requestProvider"));
setTimeout(() => { if (!wallets.size) $("pick").innerHTML = "<option value='' data-ph>No wallet found in this browser (open this page in the browser that holds it)</option>"; }, 1500);
async function api(path, body) {
  const r = await fetch(BASE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  return r.json();
}
$("connect").onclick = async () => {
  wallet = wallets.get($("pick").value); if (!wallet) return;
  try {
    [account] = await wallet.provider.request({ method: "eth_requestAccounts" });
    let chain = Number(await wallet.provider.request({ method: "eth_chainId" }));
    if (chain !== CHAIN) { await wallet.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex(CHAIN) }] }); chain = Number(await wallet.provider.request({ method: "eth_chainId" })); }
    const r = await api("/api/connect", { account, chainId: chain });
    if (r.error) throw new Error(r.error);
    let bal = "?"; try { bal = (Number(BigInt(await wallet.provider.request({ method: "eth_getBalance", params: [account, "latest"] }))) / 1e18).toFixed(6); } catch {}
    $("who").innerHTML = "Connected <span class=mono>" + account + "</span> on chain " + chain + ", balance " + bal + ". " + (bal === "0.000000" ? "<span class=bad>This account holds nothing here: the deploy will stop at its funding check. Connect the account that holds the gas.</span>" : "<span class=ok>Ready.</span>");
    $("connect").disabled = true; $("pick").disabled = true; $("now").textContent = "Waiting for the next transaction from the deploy...";
    loop();
  } catch (e) { $("who").innerHTML = "<span class=bad>" + (e.message || e) + "</span>"; }
};
function describe(tx) {
  const data = tx.data || tx.input || "0x"; const kb = ((data.length - 2) / 2 / 1024).toFixed(1);
  if (!tx.to) return "Create a contract (" + kb + " KB of code)";
  if (tx.to.toLowerCase() === "0x4e59b44847b379578588920ca78fbf26c0b4956c") return "Create a library at a fixed address (" + kb + " KB of code)";
  return "Call " + tx.to + " (" + data.slice(0, 10) + ")";
}
async function loop() {
  for (;;) {
    let job; try { job = await api("/api/next"); } catch { await new Promise((r) => setTimeout(r, 2000)); continue; }
    if (!job || !job.tx) continue;
    const tx = job.tx; $("now").textContent = "Confirm in your wallet: " + describe(tx);
    $("detail").textContent = "Transaction " + job.id + ", nonce " + Number(tx.nonce) + ", gas limit " + Number(tx.gas).toLocaleString();
    try {
      const pending = Number(await wallet.provider.request({ method: "eth_getTransactionCount", params: [account, "pending"] }));
      if (tx.nonce != null && pending !== Number(tx.nonce)) throw new Error("the wallet's next nonce is " + pending + ", the deploy expects " + Number(tx.nonce) + ": another transaction from this wallet got in between. Nothing was sent.");
      const req = { from: account, data: tx.data || tx.input, gas: tx.gas };
      if (tx.to) req.to = tx.to;
      if (tx.value && BigInt(tx.value) > 0n) req.value = tx.value;
      if (tx.maxFeePerGas) { req.maxFeePerGas = tx.maxFeePerGas; req.maxPriorityFeePerGas = tx.maxPriorityFeePerGas; } else if (tx.gasPrice) req.gasPrice = tx.gasPrice;
      const hash = await wallet.provider.request({ method: "eth_sendTransaction", params: [req] });
      await api("/api/result", { id: job.id, hash });
      const li = document.createElement("li"); li.innerHTML = describe(tx) + " <a class=mono target=_blank href='" + (EXPLORER ? EXPLORER + "/tx/" + hash : "#") + "'>" + hash.slice(0, 18) + "...</a>"; $("sent").appendChild(li);
      $("now").textContent = "Sent. Waiting for the next transaction from the deploy..."; $("detail").textContent = "";
    } catch (e) {
      await api("/api/result", { id: job.id, error: String(e.message || e) });
      $("now").innerHTML = "<span class=bad>Stopped: " + (e.message || e) + "</span>"; $("detail").textContent = "The deploy stops here; nothing after this was sent.";
    }
  }
}
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    // Browsers attach Origin to cross-site requests: only this page's own origin may use the page API.
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${PORT}`) return send(res, 403, { error: "foreign origin" });
    if (req.method === "POST" && url.pathname === `/rpc/${TOKEN}`) {
      if (origin) return send(res, 403, { error: "the RPC is for local tools, not pages" });
      return send(res, 200, await handleRpc(JSON.parse(await readBody(req))));
    }
    if (!url.pathname.startsWith(`/${TOKEN}`)) return send(res, 404, { error: "not found" });
    const path = url.pathname.slice(TOKEN.length + 1) || "/";
    if (req.method === "GET" && path === "/") return send(res, 200, PAGE.replaceAll("__LABEL__", LABEL).replaceAll("__CHAIN__", String(CHAIN_ID)).replaceAll("__EXPLORER__", EXPLORER), "text/html; charset=utf-8");
    if (req.method === "GET" && path === "/api/status") return send(res, 200, { account, chainId: CHAIN_ID, sent: items.filter((i) => i.state === "sent").map((i) => i.hash), pending: items.filter((i) => i.state === "queued" || i.state === "handed").length, failed: items.filter((i) => i.state === "failed").map((i) => i.error) });
    if (req.method === "POST" && path === "/api/connect") {
      const b = JSON.parse(await readBody(req));
      if (!/^0x[0-9a-fA-F]{40}$/.test(b.account ?? "")) return send(res, 400, { error: "bad account" });
      if (Number(b.chainId) !== CHAIN_ID) return send(res, 400, { error: `the wallet is on chain ${b.chainId}, not ${CHAIN_ID}` });
      if (EXPECT && b.account.toLowerCase() !== EXPECT) return send(res, 400, { error: `connect ${EXPECT}, not ${b.account}` });
      if (account && account.toLowerCase() !== b.account.toLowerCase() && items.some((i) => i.state !== "queued")) return send(res, 400, { error: `already deploying from ${account}` });
      account = b.account;
      log(`wallet connected ${account}`);
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && path === "/api/next") {
      const w = { res, timer: setTimeout(() => { waiters = waiters.filter((x) => x !== w); send(res, 200, {}); }, 25_000) };
      waiters.push(w);
      return flush();
    }
    if (req.method === "POST" && path === "/api/result") {
      const b = JSON.parse(await readBody(req));
      const item = items.find((i) => i.id === b.id && i.state === "handed");
      if (!item) return send(res, 404, { error: "no such pending transaction" });
      if (b.hash && /^0x[0-9a-fA-F]{64}$/.test(b.hash)) { item.state = "sent"; item.hash = b.hash; log(`sent #${item.id} ${b.hash}`); item.resolve({ hash: b.hash }); }
      else { item.state = "failed"; item.error = String(b.error ?? "refused"); log(`FAILED #${item.id} ${item.error}`); item.resolve({ error: item.error }); }
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 500, { error: String(e?.message ?? e) });
  }
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`BRIDGE_RPC=http://127.0.0.1:${PORT}/rpc/${TOKEN}`);
  console.log(`BRIDGE_PAGE=http://127.0.0.1:${PORT}/${TOKEN}/`);
  console.log(`BRIDGE_STATUS=http://127.0.0.1:${PORT}/${TOKEN}/api/status`);
});
