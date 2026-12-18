// Offline fixture for the $STARKPAD migration v3 owner kit and the owner deploy console (/owner/migration-deploy):
// a v3 snapshot built with the snapshot builder's own tree code, and a tiny in-process Starknet JSON-RPC mock that
// answers exactly the reads the kit's `plan`, `estimate` and `check` make (and records every simulate request). It
// lets a test run the REAL kit CLI (`--rpc http://127.0.0.1:PORT`) and the console's browser-side code against the
// same chain state and compare the calls byte for byte. Never touches a real network; holds no key.
// Used by scripts/starkpad-migration-deploy-console.test.mjs (register scripts/ts-esm-hook.mjs before importing).
import http from "node:http";
import { createRequire } from "node:module";
import { PINNED } from "../cairo/scripts/migration-v3-lib.mjs";
import * as PL from "../cairo/scripts/migration-v3-plan.mjs";

const require = createRequire(new URL("../package.json", import.meta.url));
const { hash } = require("starknet");

const ONE = 10n ** 18n;
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const hx = (v) => "0x" + BigInt(v).toString(16);
const u256 = (v) => [hx(BigInt(v) & ((1n << 128n) - 1n)), hx(BigInt(v) >> 128n)];

export const OWNER = pad("0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5");
export const LINKED_1 = pad("0x0371202a36c9a01197d3f65050fcc4b34b72fdbd3d1565813078e7f1be59c498"); // deployed
export const LINKED_2 = pad("0x017ab6aa41caf1c4a41f8db1fa501318f176010d591d43c6ca4da61426c0eac7"); // not deployed
export const LOCKER = pad("0x0" + "4c0c4e2".repeat(9));
export const PAUSER = pad("0x00396f42209A85438858640603b969b20057469f56FbAD5c1Db8b51077F6d795");
export const OPEN_MAG = 395n * 19802n; // 7,821,790
export const SPOT_TICK = -7_825_000; // the opening sits 3,210 ticks above spot: inside the plan guard's half spacing
export const LAUNCH_COUNT = 41n;
export const SNAP_BLOCK = 19_400_000;

/** A v3 main snapshot with the owner wallet, two linked addresses and three outside holders, cross-checked on two
 *  hosts (the kit refuses one without). */
export async function fixtureSnapshot() {
  const B = await import("./starkpad-migration-snapshot.mjs");
  const entries = [
    { holder: OWNER, amount: 45_380_000n * ONE },
    { holder: LINKED_1, amount: 30_850_000n * ONE },
    { holder: LINKED_2, amount: 23_000_000n * ONE },
    { holder: pad("0x0" + "a1".repeat(31)), amount: 1_234_567n * ONE + 89n },
    { holder: pad("0x0" + "b2".repeat(31)), amount: 7_000_000n * ONE },
    { holder: pad("0x0" + "c3".repeat(31)), amount: 500n * ONE },
  ];
  const file = await B.snapshotFile("main", SNAP_BLOCK, 1_765_500_000, entries, true);
  file.crossChecked = { rpc: "https://rpc-one.example/rpc", rpc2: "https://rpc-two.example/v0_9", root: file.root };
  return file;
}

const NAMES = [
  "platform", "config", "get_pool_price", "launch_count", "balance_of", "setup", "pools", "windows", "claimed", "totals",
  "position_of_token", "position", "bid", "terms", "get_split", "total_supply", "pending_old", "bid_ready", "owner",
];
const SEL = new Map(NAMES.map((n) => [BigInt(hash.getSelectorFromName(n)), n]));

/** The chain the mock answers from. `launched`: also the contracts the launch multicall would have created (for
 *  `check`), wired from the plan the kit printed. */
export function chainState(snap, { launched = null, oldHeld = {}, claimed = {}, deployed = [OWNER, LINKED_1] } = {}) {
  const held = new Map(Object.entries({ [OWNER]: 45_380_000n * ONE, [LINKED_1]: 30_000_000n * ONE, [LINKED_2]: 23_000_000n * ONE, ...oldHeld }).map(([k, v]) => [pad(k), BigInt(v)]));
  return { snap, launched, held, claimed: new Map(Object.entries(claimed).map(([k, v]) => [pad(k), BigInt(v)])), deployed: new Set(deployed.map(pad)) };
}

/** Starts the mock on 127.0.0.1 (random port). Returns { url, close, requests }; `requests` keeps every simulate. */
export async function startMockRpc(state) {
  const requests = [];
  const classAt = (a) => {
    const k = pad(a);
    if (k === LOCKER) return PINNED.locker;
    if (state.deployed.has(k)) return "0x36078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f";
    if (state.launched && k === pad(state.launched.migration)) return PINNED.migration;
    if (state.launched && k === pad(state.launched.newToken)) return PINNED.token;
    return null;
  };
  const L = () => state.launched;
  function call(to, fn, cd) {
    const t = pad(to);
    if (t === LOCKER) {
      if (fn === "platform") return [OWNER, "0x64", "0x258"];
      if (fn === "config") return [PL.CORE, PINNED.token];
      if (fn === "launch_count") return [hx(LAUNCH_COUNT + (L() ? 1n : 0n))];
      if (fn === "position_of_token") return [hx(LAUNCH_COUNT + 1n)];
      if (fn === "position") return ["0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", hx(L().openMag), "0x1"];
      if (fn === "bid") return [L().migration, hx(L().bidLowerMag), "0x1", hx(L().openMag), "0x1", "0x0", "0x0", "0x0", "0x1", "0x0"];
      if (fn === "terms") return [hx(PL.POOL_FEE), "0x0", "0x0", "0x0", "0x0"];
      if (fn === "get_split") return ["0x9c4", "0x9c4", "0x1388", "0x0", PL.MARKETING_WALLET];
    }
    if (t === pad(PL.CORE) && fn === "get_pool_price") return ["0x1", "0x0", hx(Math.abs(SPOT_TICK)), SPOT_TICK < 0 ? "0x1" : "0x0"];
    if (t === pad(PL.STRK) && fn === "balance_of") return u256(14_180_000_000_000_000_000n);
    if (t === pad(PL.OLD) && fn === "balance_of") return u256(state.held.get(pad(cd[0])) ?? 0n);
    if (L() && t === pad(L().newToken)) {
      if (fn === "total_supply") return u256(PL.SUPPLY);
      if (fn === "balance_of") {
        const who = pad(cd[0]);
        const own = state.claimed.get(OWNER) ?? 0n;
        if (who === OWNER) return u256(PL.TEAM + own);
        if (who === pad(L().migration)) { let c = 0n; for (const v of state.claimed.values()) c += v; return u256(BigInt(state.snap.total) - c); }
        return u256(0n);
      }
    }
    if (L() && t === pad(L().migration)) {
      const S = state.snap;
      if (fn === "setup") return [PL.OLD, L().newToken, PL.STRK, PL.CORE, LOCKER, hx(LAUNCH_COUNT + 1n), S.root, hx(S.block), ...u256(S.total), L().pauser, L().windowOwner];
      if (fn === "pools") return [...PL.OLD_POOL, L().newToken, PL.STRK, hx(PL.POOL_FEE), hx(19802n), LOCKER, hx(LAUNCH_COUNT + 1n), hx(L().openMag), "0x1", hx(L().bidLowerMag), "0x1"];
      if (fn === "windows") { const s = 1_800_000_000, cs = 30 * 86400; return [s, s + cs, 0, 0, 0, 0, 0, cs, 0, 0, s + 90 * 86400, s + cs + 30 * 86400].map(hx); }
      if (fn === "claimed") return u256(state.claimed.get(pad(cd[0])) ?? 0n);
      if (fn === "totals") { let c = 0n; for (const v of state.claimed.values()) c += v; return [...u256(c), ...Array(12).fill("0x0")]; }
    }
    throw Object.assign(new Error(`mock: no ${fn} on ${t}`), { code: 21 });
  }
  const answer = (m, p) => {
    switch (m) {
      case "starknet_chainId": return "0x534e5f4d41494e";
      case "starknet_specVersion": return "0.9.0";
      case "starknet_blockNumber": return 1_000_000;
      case "starknet_getClassHashAt": { const c = classAt(p.contract_address); if (!c) throw Object.assign(new Error("Contract not found"), { code: 20 }); return c; }
      case "starknet_getClass": if (BigInt(p.class_hash) === BigInt(PINNED.migration) || BigInt(p.class_hash) === BigInt(PINNED.token) || BigInt(p.class_hash) === BigInt(PINNED.locker)) return { abi: "[]" }; throw Object.assign(new Error("Class hash not found"), { code: 28 });
      case "starknet_getClassAt": return { abi: [{ type: "function", name: "migrate" }, { type: "function", name: "sweep" }] };
      case "starknet_getNonce": return "0x2a";
      case "starknet_call": return call(p.request.contract_address, SEL.get(BigInt(p.request.entry_point_selector)) ?? "?", p.request.calldata);
      case "starknet_simulateTransactions":
        requests.push(p);
        return p.transactions.map((tx) => ({
          transaction_trace: tx.type === "DECLARE" ? { type: "DECLARE" } : { type: "INVOKE", execute_invocation: { result: [] } },
          fee_estimation: { overall_fee: "0x10a741a462780000", l2_gas_consumed: "0x1", l1_gas_consumed: "0x0", l1_data_gas_consumed: "0x0" },
        }));
      default: throw Object.assign(new Error(`mock: method ${m}`), { code: -32601 });
    }
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let j;
      try { j = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      let out;
      try { out = { jsonrpc: "2.0", id: j.id, result: answer(j.method, j.params) }; } catch (e) { out = { jsonrpc: "2.0", id: j.id, error: { code: e.code ?? -32603, message: String(e.message) } }; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/rpc`, requests, close: () => new Promise((r) => server.close(r)), answer };
}
