#!/usr/bin/env node
// REHEARSAL ONLY: plays wallet-bridge.mjs's browser page against an anvil FORK, so SIGNER=bridge can be
// rehearsed end to end without a browser (deploy.sh starts it when MODE=rehearse BROWSER_APP=none).
// It does exactly what the page's script does - connect once, then long-poll /api/next, check the
// nonce, eth_sendTransaction, report the hash to /api/result - except that the "wallet" is the fork's
// own unlocked dev account (anvil account 0), which needs no key at all.
//
//   PAGE=http://127.0.0.1:8588/<token>/ WALLET_RPC=http://127.0.0.1:86xx ACCOUNT=0xf39F… node fake-wallet.mjs
const { PAGE, WALLET_RPC, ACCOUNT } = process.env;
if (!PAGE || !WALLET_RPC || !/^0x[0-9a-fA-F]{40}$/.test(ACCOUNT ?? "")) { console.error("PAGE, WALLET_RPC and ACCOUNT are required"); process.exit(2); }
if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(PAGE) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(WALLET_RPC)) { console.error("local URLs only: this signs on a fork"); process.exit(2); }
const BASE = PAGE.replace(/\/$/, "");
let id = 0;
async function wallet(method, params = []) {
  const r = await fetch(WALLET_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const d = await r.json();
  if (d.error) throw new Error(d.error.message ?? JSON.stringify(d.error));
  return d.result;
}
async function api(path, body) {
  const r = await fetch(BASE + path, body
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : {});
  return r.json();
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const chainId = Number(await wallet("eth_chainId"));
const c = await api("/api/connect", { account: ACCOUNT, chainId });
if (c.error) { console.error("connect refused:", c.error); process.exit(3); }
log(`connected ${ACCOUNT} on chain ${chainId}`);
for (;;) {
  let job;
  try { job = await api("/api/next"); } catch { await new Promise((r) => setTimeout(r, 1000)); continue; }
  if (!job || !job.tx) continue;
  const tx = job.tx;
  try {
    const pending = Number(await wallet("eth_getTransactionCount", [ACCOUNT, "pending"]));
    if (tx.nonce != null && pending !== Number(tx.nonce)) throw new Error(`the wallet's next nonce is ${pending}, the deploy expects ${Number(tx.nonce)}`);
    const req = { from: ACCOUNT, data: tx.data || tx.input, gas: tx.gas };
    if (tx.to) req.to = tx.to;
    if (tx.value && BigInt(tx.value) > 0n) req.value = tx.value;
    if (tx.maxFeePerGas) { req.maxFeePerGas = tx.maxFeePerGas; req.maxPriorityFeePerGas = tx.maxPriorityFeePerGas; } else if (tx.gasPrice) req.gasPrice = tx.gasPrice;
    const hash = await wallet("eth_sendTransaction", [req]);
    await api("/api/result", { id: job.id, hash });
    log(`#${job.id} ${tx.to ? `call ${tx.to}` : "create"} nonce ${Number(tx.nonce)} -> ${hash}`);
  } catch (e) {
    await api("/api/result", { id: job.id, error: String(e.message || e) });
    log(`#${job.id} REFUSED: ${e.message || e}`);
  }
}
