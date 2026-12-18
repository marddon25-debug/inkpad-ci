#!/usr/bin/env node
// NEAR community snapshots (lib/near/community.ts) against an independent node:crypto port of
// the contract's rules (contracts/near/pad_launch/token/src/community.rs):
// leaf = sha256(0x00 || "<account>:<weight>"), node = sha256(0x01 || min || max), odd node carried.
// The committed testnet proof file public/near-community/rwd.pad-near-r3.testnet/0.json is the
// cross-check: its root was accepted by the testnet market and both holders claimed with it.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const com = await import("../lib/near/community.ts");
const chains = await import("../lib/chains.ts");

const sha = (...parts) => { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
const leaf = (a, w) => sha(Buffer.from([0]), Buffer.from(`${a}:${w}`));
const node = (a, b) => (Buffer.compare(a, b) <= 0 ? sha(Buffer.from([1]), a, b) : sha(Buffer.from([1]), b, a));
function refRoot(items) {
  let level = items.map(([a, w]) => leaf(a, w));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? node(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0].toString("hex");
}

test("leaf and node hashes match the contract rules", async () => {
  assert.equal(Buffer.from(await com.leafHash("alice.near", 123n)).toString("hex"), leaf("alice.near", 123n).toString("hex"));
  const a = leaf("a.near", 1n), b = leaf("b.near", 2n);
  assert.equal(Buffer.from(await com.nodeHash(a, b)).toString("hex"), node(a, b).toString("hex"));
  assert.equal(Buffer.from(await com.nodeHash(b, a)).toString("hex"), node(a, b).toString("hex"), "sorted pair");
});

test("trees of 1..9 holders: root equals the reference and every proof verifies", async () => {
  for (let n = 1; n <= 9; n++) {
    const entries = Array.from({ length: n }, (_, i) => ({ account: `h${i}.testnet`, weight: BigInt(i * 7 + 1) }));
    const t = await com.buildTree(entries);
    assert.equal(t.root, refRoot(entries.map((e) => [e.account, e.weight])), `n=${n}`);
    for (const e of entries) assert.ok(await com.verifyProof(e.account, e.weight, t.proofs.get(e.account), t.root));
    // Wrong weight, wrong account and a truncated proof are refused.
    const e0 = entries[0];
    assert.equal(await com.verifyProof(e0.account, e0.weight + 1n, t.proofs.get(e0.account), t.root), false);
    assert.equal(await com.verifyProof("mallory.testnet", e0.weight, t.proofs.get(e0.account), t.root), false);
    if (n > 1) assert.equal(await com.verifyProof(e0.account, e0.weight, t.proofs.get(e0.account).slice(1), t.root), false);
  }
});

test("the testnet proof file (accepted on chain, claimed by both holders) re-derives", async () => {
  const f = JSON.parse(readFileSync(new URL("../public/near-community/rwd.pad-near-r3.testnet/0.json", import.meta.url)));
  assert.equal(f.root, "8de94c68d694d060d27713c57f62c8b3aac920867ed7b7728d59134a0ab4b41d");
  assert.equal(refRoot(f.holders.map((h) => [h.account, BigInt(h.weight)])), f.root);
  assert.equal(f.holders.reduce((s, h) => s + BigInt(h.weight), 0n).toString(), f.total_weight);
  for (const h of f.holders) assert.ok(await com.verifyProof(h.account, BigInt(h.weight), h.proof, f.root));
});

test("exclusions: the market, Ref, factories, wNEAR, burn and zero balances are not community", () => {
  const cfg = chains.nearChain("near-testnet");
  const token = `rwd.${cfg.factory}`;
  const ex = com.excludedHolders(cfg, token);
  for (const a of [token, cfg.refExchange, cfg.factory, ...(cfg.legacyFactories ?? []), cfg.wnear]) assert.ok(ex.has(a), a);
  const entries = com.snapshotEntries([
    { account_id: "bob.testnet", balance: "5" },
    { account_id: cfg.refExchange, balance: "100" },
    { account_id: "zero.testnet", balance: "0" },
    { account_id: "0".repeat(64), balance: "9" },
    { account_id: "alice.testnet", balance: "3" },
  ], ex);
  assert.deepEqual(entries.map((e) => [e.account, e.weight]), [["alice.testnet", 3n], ["bob.testnet", 5n]]);
});

test("claimable math: floor pro rata, never more than accrued in total", () => {
  const ep = { accrued: "1000", total_weight: "3" };
  const shares = [1n, 1n, 1n].map((w) => com.claimableLocal(ep, w, 0n));
  assert.deepEqual(shares, [333n, 333n, 333n]);
  assert.equal(com.claimableLocal(ep, 1n, 333n), 0n);
  assert.equal(com.claimableLocal({ accrued: "1600", total_weight: "3" }, 1n, 333n), 200n, "later accrual adds on top");
});
