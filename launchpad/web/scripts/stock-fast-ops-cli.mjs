// Shared wiring of the fast-lane operations scripts (stock-fast-rebalance / -gas / -excess): argument parsing, the
// kill switch, the journal, chain reads over plain JSON-RPC, and the two senders. Loaded by those scripts only.
// Keys come from the environment exactly as the solver reads them (never from a file, never printed, never journalled).
import { registerHooks, register } from "node:module";
registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; if (s === "next/server") return n("next/server.js", c); return n(s, c); } });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import fs from "node:fs";
import path from "node:path";

export const O = await import("../lib/server/starknet/stockFastOps.ts");

export function parseArgs(argv = process.argv.slice(2)) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) { a._.push(k); continue; }
    const nx = argv[i + 1];
    if (nx === undefined || nx.startsWith("--")) a[k.slice(2)] = true; else { a[k.slice(2)] = nx; i++; }
  }
  return a;
}
const need = (name) => { const v = (process.env[name] || "").trim(); if (!v) throw new Error(`${name} is not set`); return v; };
export const env = (name, d = "") => (process.env[name] || "").trim() || d;

/** The three kill switches, read the way the solver reads them (env flag, kill file, store row). A store that is not
 *  configured counts as "row absent"; a configured store that does not answer throws (callers treat it as ON). */
export async function kill() {
  const { liveKill } = await import("../lib/server/starknet/stockFastLive.ts");
  return liveKill();
}
/** Append-only journal, fsynced (the solver's journal file unless STOCK_FAST_OPS_JOURNAL says otherwise). */
export function journal(file = env("STOCK_FAST_OPS_JOURNAL", env("STOCK_FAST_JOURNAL", path.join(process.cwd(), ".data", "stock-fast-journal.jsonl"))), tag = "ops") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a");
  return (row) => fs.writeSync(fd, JSON.stringify({ t: new Date().toISOString(), src: tag, ...row }, (_k, v) => (typeof v === "bigint" ? String(v) : v)) + "\n") && fs.fsyncSync(fd);
}
/** Alerts: the journal always; plus a webhook when STOCK_FAST_ALERT_WEBHOOK is set (the same one the solver pages). */
export function alarmer(log) {
  const hook = env("STOCK_FAST_ALERT_WEBHOOK");
  return async (a) => {
    log({ ev: "alarm", ...a });
    process.stderr.write(`ALARM [${a.level}] ${a.key}: ${a.text}\n`);
    if (hook) await fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `[STARKPad fast lane] ${a.text}`, key: a.key, level: a.level }), signal: AbortSignal.timeout(5_000) }).catch(() => {});
  };
}

const rpc = async (url, method, params) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8_000) });
  const j = await r.json();
  if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 300));
  return j.result;
};
export const SN_RPC = () => env("STARKNET_RPC_URL", "https://starknet-rpc.publicnode.com");
export const RH_RPC = () => env("RH_RPC", "https://rpc.mainnet.chain.robinhood.com");
const { hash } = await import("starknet");
export const sel = (n) => hash.getSelectorFromName(n);
const BAL_OF = sel("balance_of");
export async function snBalance(token, who) {
  const r = await rpc(SN_RPC(), "starknet_call", [{ contract_address: token, entry_point_selector: BAL_OF, calldata: [who] }, "latest"]);
  return BigInt(r[0]) + (BigInt(r[1] ?? 0) << 128n);
}
export async function snCall(to, selector, calldata) { return rpc(SN_RPC(), "starknet_call", [{ contract_address: to, entry_point_selector: selector, calldata }, "latest"]); }
export async function rhErc20Balance(token, who) {
  const r = await rpc(RH_RPC(), "eth_call", [{ to: token, data: "0x70a08231" + who.slice(2).toLowerCase().padStart(64, "0") }, "latest"]);
  return BigInt(r);
}
export async function rhEthBalance(who) { return BigInt(await rpc(RH_RPC(), "eth_getBalance", [who, "latest"])); }

/** Send Starknet calls from an account whose address and key are in the environment, after checking the address is
 *  the one the caller pinned. */
export async function snSender(addrVar, keyVar, pinned) {
  const { Account, RpcProvider } = await import("starknet");
  const address = need(addrVar), signer = need(keyVar);
  if (pinned && BigInt(address) !== BigInt(pinned)) throw new Error(`${addrVar} is not the pinned account`);
  const acct = new Account({ provider: new RpcProvider({ nodeUrl: SN_RPC() }), address, signer });
  return async (calls) => (await acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })))).transaction_hash;
}
export async function rhSender(keyVar) {
  const { createWalletClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(need(keyVar));
  const w = createWalletClient({ account, transport: http(RH_RPC()) });
  return { address: account.address, sendEth: (to, value) => w.sendTransaction({ chain: null, to, value }) };
}
/** A file-backed state row next to the journal (the scripts run outside the server; one file per operation). */
export function fileState(name, empty) {
  const f = path.join(path.dirname(env("STOCK_FAST_OPS_JOURNAL", env("STOCK_FAST_JOURNAL", path.join(process.cwd(), ".data", "x")))), `stock-fast-${name}.state.json`);
  return {
    file: f,
    state: async () => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : empty()),
    saveState: async (s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + ".tmp", JSON.stringify(s, (_k, v) => (typeof v === "bigint" ? String(v) : v), 1)); fs.renameSync(f + ".tmp", f); },
  };
}
export const show = (x) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? String(v) : v), 2);
