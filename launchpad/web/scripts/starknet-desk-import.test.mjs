// Desk wallet import: parsing, chain detection by ADDRESS only (the key never reaches a probe / fetch), encrypted
// browser storage round trip, and the UI's static guarantees (no key in fetch, URL, or plain localStorage).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ec } from "starknet";
import { parseImport, resolveImport, ozAddress, argentAddress, sealImported, openImported, mergeImported, felt } from "../lib/starknet/snImport.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const K1 = felt(123456789n), K2 = felt(987654321n), K3 = felt(55555n), K4 = felt(777n);
const pub = (k) => felt(ec.starkCurve.getStarkKey(k));

test("parseImport: bare keys, address,key, header CSV, junk lines named", () => {
  const { rows, errors } = parseImport(`# my keys\n${K1}\n0xabc,${K2}\nnot a key\n${K1}\n`);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].secret, K1); assert.equal(rows[0].address, undefined);
  assert.equal(rows[1].address, felt("0xabc")); assert.equal(rows[1].secret, K2);
  assert.equal(errors.length, 1);
  const csv = parseImport(`private_key,address\n${K3},0x123\n`);
  assert.equal(csv.rows[0].secret, K3); assert.equal(csv.rows[0].address, felt("0x123"));
  assert.equal(parseImport("0x0").rows.length, 0);
});

// a fake chain: OZ account of K1 deployed; Argent of K2 deployed (no guardian); Braavos-like at 0xb0 for K3; K4 nothing
function fakeChain(calls) {
  const accts = new Map([
    [ozAddress(pub(K1)), { cls: "0x540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688", get_public_key: [pub(K1)] }],
    [argentAddress(pub(K2)), { cls: "0x36078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f", get_owner: [pub(K2)], get_guardian: ["0x0"] }],
    [felt("0xb0"), { cls: "0x816dd0297efc55dc1e7559020a3a825e81ef734b558f03c83325d4da7e6253", get_public_key: [pub(K3)] }],
    [felt("0xb1"), { cls: "0x1", get_public_key: [pub(K1)] }],
  ]);
  return {
    classHashAt: async (a) => { calls.push(["classHashAt", a]); return accts.get(felt(a))?.cls ?? null; },
    call: async (a, ep, cd = []) => { calls.push(["call", a, ep, ...cd]); return accts.get(felt(a))?.[ep] ?? null; },
  };
}

test("resolveImport: detects OZ / Argent / Braavos, undeployed and wrong-key accounts; keys never reach the chain", async () => {
  const calls = [];
  const rows = parseImport([K1, K2, `0xb0,${K3}`, K4, `0xb1,${K3}`].join("\n")).rows;
  const r = await resolveImport(rows, fakeChain(calls));
  assert.deepEqual(r.map((w) => [w.kind, w.deployed, w.usable]), [["oz", true, true], ["argent", true, true], ["braavos", true, true], ["oz", false, true], ["oz", true, false]]);
  assert.equal(r[3].address, ozAddress(pub(K4)));
  assert.match(r[4].note, /doesn't control/);
  // the network grep: no private key (in any spelling) in anything sent to the chain
  const sent = JSON.stringify(calls).toLowerCase();
  for (const k of [K1, K2, K3, K4]) { assert.ok(!sent.includes(k.toLowerCase())); assert.ok(!sent.includes(BigInt(k).toString(16))); assert.ok(!sent.includes(BigInt(k).toString())); }
});

test("an Argent account with a guardian is shown but not usable", async () => {
  const p = { classHashAt: async () => "0x1", call: async (_a, ep) => (ep === "get_owner" ? [pub(K2)] : ep === "get_guardian" ? ["0x5"] : null) };
  const [w] = await resolveImport(parseImport(`0xaa,${K2}`).rows, p);
  assert.equal(w.usable, false); assert.match(w.note, /guardian/);
});

test("storage: sealed with the desk seed, opens only with it; ciphertext holds no key", async () => {
  const list = await resolveImport(parseImport(K4).rows, { classHashAt: async () => null, call: async () => null });
  const seed = "0x" + "11".repeat(32);
  const blob = await sealImported(list, seed);
  const s = JSON.stringify(blob);
  assert.ok(!s.includes(K4.slice(2)) && !s.includes(BigInt(K4).toString(16)));
  assert.deepEqual(await openImported(blob, seed), list);
  assert.deepEqual(await openImported(blob, "0x" + "22".repeat(32)), []);
  assert.equal(mergeImported(list, list).length, 1);
});

test("UI: keys go only to the encrypted store; the probe takes addresses; forget + not-deployed shown", () => {
  const desk = read("components/bundle/StarknetDesk.tsx");
  const lib = read("lib/starknet/snImport.ts");
  assert.ok(!/fetch\(/.test(lib), "the import lib makes no requests of its own");
  assert.match(desk, /localStorage\.setItem\(impKey, JSON\.stringify\(blob\)\)/);
  assert.ok(!/localStorage\.setItem\([^)]*secret/.test(desk));
  assert.ok(!/fetch\([^)]*(secret|privateKey|imp\b)/.test(desk));
  assert.match(desk, /data-import-row=\{w\.usable \? \(w\.deployed \? "ready" : "undeployed"\) : "blocked"\}/);
  assert.match(desk, /onForget=/);
  const ad = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(ad, /export function snChainProbe\(\)/);
  assert.ok(!/snChainProbe[\s\S]{0,400}secret/.test(ad));
});
