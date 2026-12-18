// Starts anvil mainnet forks, funds ONE fresh impersonated address on each (native + test tokens,
// by writing the token's balance slot), and writes forks.json for the wallet shim + server env.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
const ANVIL = `${process.env.HOME}/.foundry/bin/anvil`, CAST = `${process.env.HOME}/.foundry/bin/cast`;
export const CHAINS = [
  { id: 56, port: 8701, rpc: "https://bsc-mainnet.public.blastapi.io", tokens: ["0x55d398326f99059fF775485246999027B3197955", "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82"] },
  { id: 8453, port: 8702, rpc: "https://base-mainnet.public.blastapi.io", tokens: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x940181a94A35A4569E4529A3CDfB74e38FD98631"] },
  { id: 42161, port: 8703, rpc: "https://arb1.arbitrum.io/rpc", tokens: ["0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "0x912CE59144191C1204E64559FE8253a0e49E6548"] },
  { id: 1, port: 8704, rpc: "https://eth-mainnet.public.blastapi.io", tokens: ["0xdAC17F958D2ee523a2206206994597C13D831ec7", "0x514910771AF9Ca656af840dff83E8264EcF986CA"] },
  { id: 137, port: 8705, rpc: "https://polygon.drpc.org", tokens: ["0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"] },
  { id: 10, port: 8706, rpc: "https://mainnet.optimism.io", tokens: ["0x4200000000000000000000000000000000000042"] },
  { id: 43114, port: 8707, rpc: "https://api.avax.network/ext/bc/C/rpc", tokens: ["0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"] },
  { id: 100, port: 8708, rpc: "https://rpc.gnosischain.com", tokens: [] },
  { id: 25, port: 8709, rpc: "https://evm.cronos.org", tokens: [] },
];
const only = process.argv[2] ? process.argv[2].split(",").map(Number) : null;
const acct = fs.existsSync("acct.txt") ? fs.readFileSync("acct.txt", "utf8").trim() : "0x" + crypto.randomBytes(20).toString("hex");
fs.writeFileSync("acct.txt", acct);
const rpc = async (port, method, params) => (await (await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json());
const pad = (h) => h.replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function fundToken(port, token, amount) {
  // Solidity mapping balances[addr] at slot s: keccak(pad(addr) . pad(s)). Find s by trying.
  const bal = async () => BigInt((await rpc(port, "eth_call", [{ to: token, data: "0x70a08231" + pad(acct) }, "latest"])).result ?? "0x0");
  for (let s = 0; s < 64; s++) {
    for (const order of ["solidity", "vyper"]) {
      const key = order === "solidity" ? execFileSync(CAST, ["index", "address", acct, String(s)]).toString().trim() : execFileSync(CAST, ["keccak", "0x" + pad("0x" + s.toString(16)) + pad(acct)]).toString().trim();
      const prev = (await rpc(port, "eth_getStorageAt", [token, key, "latest"])).result;
      await rpc(port, "anvil_setStorageAt", [token, key, "0x" + amount.toString(16).padStart(64, "0")]);
      if ((await bal()) === amount) return s;
      await rpc(port, "anvil_setStorageAt", [token, key, prev]);
    }
  }
  return -1;
}
const procs = [];
for (const c of CHAINS.filter((c) => !only || only.includes(c.id))) {
  const p = spawn(ANVIL, ["--fork-url", c.rpc, "--chain-id", String(c.id), "--port", String(c.port), "--silent", "--no-rate-limit"], { stdio: "ignore", detached: true });
  p.unref();
  procs.push(p.pid);
}
await new Promise((r) => setTimeout(r, 9000));
const prev = fs.existsSync("forks.json") ? JSON.parse(fs.readFileSync("forks.json", "utf8")) : { forks: {}, pids: [] };
const out = { ...prev.forks };
for (const c of CHAINS.filter((c) => !only || only.includes(c.id))) {
  try {
    await rpc(c.port, "anvil_impersonateAccount", [acct]);
    await rpc(c.port, "anvil_setBalance", [acct, "0x" + (100000n * 10n ** 18n).toString(16)]);
    const funded = [];
    for (const t of c.tokens) {
      const dec = Number(BigInt((await rpc(c.port, "eth_call", [{ to: t, data: "0x313ce567" }, "latest"])).result));
      const slot = await fundToken(c.port, t, 1000n * 10n ** BigInt(dec));
      funded.push(`${t.slice(0, 8)}:slot${slot}`);
    }
    out[c.id] = `http://127.0.0.1:${c.port}`;
    console.log("fork", c.id, "ok", funded.join(" "));
  } catch (e) {
    console.log("fork", c.id, "FAILED", e.message);
  }
}
fs.writeFileSync("forks.json", JSON.stringify({ acct, forks: out, pids: [...(prev.pids ?? []), ...procs] }, null, 1));
console.log("account", acct);
