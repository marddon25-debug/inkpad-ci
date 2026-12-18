// Local-only MetaMask-shaped EIP-1193 wallet for UI e2e: announces over EIP-6963 as io.metamask,
// answers like MetaMask (4902 for unknown chains, 4001 for rejects), and runs every call on a
// local anvil FORK (anvil signs for its own unlocked dev account: this holds no keys).
import http from "node:http";
import fs from "node:fs";
const CFG = JSON.parse(fs.readFileSync(new URL("./forks.json", import.meta.url), "utf8"));
const FORKS = CFG.forks;
const ACCT = CFG.acct;
let chain = 56;
export const reset = () => { chain = 56; };
const log = [];
const SHIM = `(() => {
  const B = "http://127.0.0.1:3996";
  const subs = {};
  const emit = (ev, v) => (subs[ev] || []).forEach((f) => { try { f(v); } catch {} });
  const provider = {
    isMetaMask: true, _metamask: { isUnlocked: async () => true },
    on: (ev, f) => { (subs[ev] = subs[ev] || []).push(f); return provider; },
    removeListener: (ev, f) => { subs[ev] = (subs[ev] || []).filter((x) => x !== f); return provider; },
    request: async ({ method, params }) => {
      // Like MetaMask: no accounts until this site asked to connect (per page session).
      if (method === "eth_accounts" && !window.__mmConnected) return [];
      if (method === "eth_requestAccounts" || method === "wallet_requestPermissions") window.__mmConnected = true;
      const r = await fetch(B + "/req", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, params }) });
      const j = await r.json();
      if (j.event) emit(j.event.name, j.event.value);
      if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
      return j.result;
    },
  };
  window.__mm = provider;
  const info = { uuid: "test-mm-evm", name: "MetaMask", rdns: "io.metamask", icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f6851b"/></svg>') };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
  return "announced";
})()`;
const rpc = async (url, method, params) => (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) })).json());
http.createServer(async (req, res) => {
  const origin = req.headers.origin ?? "";
  const cors = { "access-control-allow-origin": origin || "*", "access-control-allow-headers": "content-type", "cache-control": "no-store" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  if (req.url === "/w.js") { res.writeHead(200, { ...cors, "content-type": "text/javascript" }); return res.end(SHIM); }
  if (req.url === "/reset") { chain = 56; log.length = 0; res.writeHead(200, cors); return res.end("ok"); }
  if (req.url === "/log") { res.writeHead(200, { ...cors, "content-type": "application/json" }); return res.end(JSON.stringify(log.slice(-200))); }
  if (!/^http:\/\/(localhost|127\.0\.0\.1):3112$/.test(origin)) { res.writeHead(404); return res.end(); }
  let body = ""; for await (const c of req) body += c;
  const send = (x) => { res.writeHead(200, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify(x)); };
  const { method, params } = JSON.parse(body);
  const entry = { t: new Date().toISOString().slice(11, 19), chain, method, params: JSON.stringify(params ?? null).slice(0, 300) };
  log.push(entry);
  try {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return send({ result: [ACCT] });
    if (method === "eth_chainId") return send({ result: "0x" + chain.toString(16) });
    if (method === "net_version") return send({ result: String(chain) });
    if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return send({ result: [{ parentCapability: "eth_accounts" }] });
    if (method === "wallet_revokePermissions") return send({ result: null });
    if (method === "wallet_switchEthereumChain") {
      const id = Number(BigInt(params[0].chainId));
      if (!FORKS[id]) { entry.out = "4902"; return send({ error: { code: 4902, message: `Unrecognized chain ID "${params[0].chainId}". Try adding the chain using wallet_addEthereumChain first.` } }); }
      chain = id;
      return send({ result: null, event: { name: "chainChanged", value: "0x" + id.toString(16) } });
    }
    if (method === "wallet_addEthereumChain") {
      const p = params[0];
      entry.add = p;
      // MetaMask validates: decimals 18, https rpc, chainName present.
      if (p.nativeCurrency?.decimals !== 18 || !p.rpcUrls?.length || !p.chainName) return send({ error: { code: -32602, message: "invalid addEthereumChain params" } });
      if (!FORKS[Number(BigInt(p.chainId))]) return send({ error: { code: 4001, message: "User rejected (no fork for this chain in the test wallet)" } });
      chain = Number(BigInt(p.chainId));
      return send({ result: null, event: { name: "chainChanged", value: p.chainId } });
    }
    if (method === "personal_sign" || method === "eth_signTypedData_v4") {
      const j = await rpc(FORKS[chain], method, params);
      return send(j.error ? { error: j.error } : { result: j.result });
    }
    if (method === "eth_sendTransaction") {
      const tx = params[0];
      if (tx.from?.toLowerCase() !== ACCT.toLowerCase()) return send({ error: { code: -32602, message: "from must be the connected account" } });
      if (tx.chainId && Number(BigInt(tx.chainId)) !== chain) return send({ error: { code: -32602, message: "chainId mismatch" } });
      // What MetaMask's "Estimated changes" would show: simulate with transfer tracing.
      const sim = await rpc(FORKS[chain], "eth_simulateV1", [{ blockStateCalls: [{ calls: [{ from: tx.from, to: tx.to, data: tx.data ?? "0x", value: tx.value ?? "0x0" }] }], traceTransfers: true, validation: false }, "latest"]);
      const call = sim.result?.[0]?.calls?.[0];
      entry.sim = call ? (call.status === "0x1" ? "ok" : "REVERT " + (call.error?.message ?? "")) : "n/a " + JSON.stringify(sim.error ?? {}).slice(0, 80);
      entry.preview = call?.logs?.filter((l) => l.topics?.[0] === "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef").map((l) => ({ token: l.address, from: "0x" + l.topics[1].slice(26), to: "0x" + l.topics[2].slice(26), amount: BigInt(l.data).toString() }));
      const j = await rpc(FORKS[chain], "eth_sendTransaction", [tx]);
      entry.out = j.error ? "ERR " + j.error.message : j.result;
      if (j.result) await rpc(FORKS[chain], "evm_mine", []);
      return send(j.error ? { error: { code: -32603, message: j.error.message } } : { result: j.result });
    }
    const j = await rpc(FORKS[chain], method, params);
    return send(j.error ? { error: j.error } : { result: j.result });
  } catch (e) {
    entry.out = "EXC " + e.message;
    return send({ error: { code: -32603, message: String(e.message) } });
  }
}).listen(3996, "127.0.0.1", () => console.log("evm shim on 127.0.0.1:3996"));
