#!/usr/bin/env node
// STARKPad trade-tape lag probe. READ-ONLY: public Starknet RPC reads only; nothing is signed or sent, no key or .env
// file is read, the live site (:3990, starkpad.fun) is never contacted. Runs the REAL trade indexer in this process on
// a throwaway store (TRADE_STORE_PATH in a temp dir, file KV under that dir as cwd), follows $STARKPAD plus `--load N`
// other Starknet tokens that traded in the last blocks (the live server follows hundreds), and compares, for every
// trade of a followed token the chain shows (Ekubo core Swapped events, read directly, accepted blocks only), the moment it
// first appears in the store with its block's timestamp.
//
//   node --conditions=react-server --import ./scripts/sn-server-register.mjs scripts/sn-tape-lag-probe.mjs [--secs 240] [--load 20] [--json out.json]
//
// Prints the landing delay (store time - block time) per trade: p50 / p95 / max, trades missed, and the indexer's RPC
// call count. Run it before and after a change of lib/server/tradeIndexer.ts / swapWatch.ts on the same machine.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WEB = new URL("../", import.meta.url).pathname;
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const SECS = Number(opt("--secs", 240));
const LOAD = Number(opt("--load", 20));
const jsonOut = opt("--json", "");

const dir = mkdtempSync(join(tmpdir(), "sn-tape-probe-"));
process.chdir(dir);
process.env.TRADE_STORE_PATH = join(dir, "trades.sqlite");
for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "STARKNET_RPC_URL", "LOCAL_KV"]) delete process.env[k];

const STARKPAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const CORE = "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
const NODES = ["https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo", "https://starknet-rpc.publicnode.com"];

// The indexer's RPC calls, counted (the probe's own truth reads use the original fetch).
const realFetch = globalThis.fetch;
let rpcCalls = 0;
globalThis.fetch = (u, o) => { if (typeof u === "string" && /starknet|zan\.top|onfinality/.test(u)) rpcCalls++; return realFetch(u, o); };

const { selector, rpcSlotStats } = await import(WEB + "lib/server/starknet/rpc.ts");
const SWAPPED = selector("Swapped");
const rpc = async (method, params) => {
  for (const u of NODES) {
    try {
      const r = await realFetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8_000) });
      const j = await r.json();
      if (j.result !== undefined) return j.result;
    } catch { /* next node */ }
  }
  throw new Error(`${method}: no node answered`);
};
const felt = (x) => { try { return `0x${BigInt(x).toString(16).padStart(64, "0")}`; } catch { return ""; } };

const store = await import(WEB + "lib/server/tradeStore.ts");
const ix = await import(WEB + "lib/server/tradeIndexer.ts");
if (!store.storeReady()) throw new Error("store did not open");

// Followed like the live server: $STARKPAD (always), and LOAD other tokens that just traded on Ekubo as our streams.
let head = Number(await rpc("starknet_blockNumber", []));
const recent = await rpc("starknet_getEvents", { filter: { address: CORE, keys: [[SWAPPED]], from_block: { block_number: head - 60 }, to_block: { block_number: head }, chunk_size: 1000 } });
const traded = [...new Set(recent.events.flatMap((e) => [felt(e.data[1]), felt(e.data[2])]))].filter((t) => t && t !== STARKPAD).slice(0, LOAD);
ix.snSeedOurs([STARKPAD, ...traded]);
ix.watch("term", "starknet", STARKPAD, { terminal: true });
ix.ensureIndexer();
console.log(`[probe] following $STARKPAD + ${traded.length} tokens for ${SECS} s; store ${process.env.TRADE_STORE_PATH}`);

const followed = new Set([STARKPAD, ...traded]);
const chain = new Map(); // token|tx -> block time (s), every Ekubo swap of a followed token
const landed = new Map(); // token|tx -> first seen in the store (ms)
const visible = new Map(); // token|tx -> when this probe first saw it in an accepted block (ms)
const t0 = Date.now();
let cursor = head;
const ts = new Map();
const blockTs = async (b) => { if (!ts.has(b)) ts.set(b, (await rpc("starknet_getBlockWithTxHashes", { block_id: { block_number: b } })).timestamp); return ts.get(b); };
const samples = [];
while (Date.now() - t0 < SECS * 1000) {
  try {
    head = Number(await rpc("starknet_blockNumber", []));
    if (head > cursor) {
      let cont;
      do {
        const p = await rpc("starknet_getEvents", { filter: { address: CORE, keys: [[SWAPPED]], from_block: { block_number: cursor + 1 }, to_block: { block_number: head }, chunk_size: 1000, ...(cont ? { continuation_token: cont } : {}) } });
        for (const e of p.events) for (const tok of [felt(e.data[1]), felt(e.data[2])]) if (followed.has(tok)) { const k = `${tok}|${felt(e.transaction_hash)}`; if (!chain.has(k)) { visible.set(k, Date.now()); chain.set(k, await blockTs(e.block_number)); } }
        cont = p.continuation_token;
      } while (cont);
      cursor = head;
    }
  } catch (e) { console.log("[probe] truth read failed:", String(e.message).slice(0, 80)); }
  for (const tok of followed) {
    const rows = store.readTrades(store.streamId("term", "starknet", tok), { limit: 400 }).filter((t) => !t.pending);
    for (const r of rows) { const k = `${tok}|${felt(r.txHash)}`; if (!landed.has(k)) landed.set(k, Date.now()); }
  }
  // the oldest chain swap (after the probe started) whose trade is still not stored, if it later lands
  samples.push({ s: Math.round((Date.now() - t0) / 1000), lane: rpcSlotStats(), waiting: [...chain.keys()].filter((k) => !landed.has(k)).length });
  await new Promise((r) => setTimeout(r, 1_000));
}

// A trade seen on chain before the store opened its first read is counted from the probe's start.
const delays = [], sinceVisible = [];
let missed = 0;
for (const [h, bt] of chain) {
  const at = landed.get(h);
  if (at === undefined) { missed++; continue; }
  delays.push(Math.max(0, at / 1000 - Math.max(bt, t0 / 1000)));
  sinceVisible.push(Math.max(0, (at - visible.get(h)) / 1000));
}
const qq = (arr) => { arr.sort((a, b) => a - b); return (p) => (arr.length ? Math.round(arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] * 10) / 10 : null); };
const q = qq(delays), qv = qq(sinceVisible);
const status = ix.indexerStatus();
const out = {
  secs: SECS, load: traded.length, chainTrades: chain.size, landed: delays.length, missed,
  // from the block's timestamp (includes the chain's own ~5 s to accept a block), and from when the probe's own 1 s poll
  // first saw it in an accepted block
  delayS: { p50: q(0.5), p95: q(0.95), max: q(1) },
  sinceVisibleS: { p50: qv(0.5), p95: qv(0.95), max: qv(1) },
  bgQueueMax: Math.max(0, ...samples.map((x) => x.lane.bgWaiting)), bgQueueAvg: Math.round(samples.reduce((a, x) => a + x.lane.bgWaiting, 0) / Math.max(1, samples.length)), userQueueMax: Math.max(0, ...samples.map((x) => x.lane.waiting)),
  rpcCalls, rpcPerSec: Math.round((rpcCalls / SECS) * 10) / 10,
  snTape: status.snTape ?? null,
};
console.log(JSON.stringify(out, null, 1));
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ ...out, samples }, null, 1));
process.exit(0);
