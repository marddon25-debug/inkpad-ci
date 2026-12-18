// lib/stellar/merkle.ts against a real community snapshot published by the admin tool
// (contracts/stellar/pad_launch/scripts/community-snapshot.mjs) and claimed on testnet.
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const mk = await import("../lib/stellar/merkle.ts");
const { Address } = await import("@stellar/stellar-sdk");

const base = new URL("../public/stellar-proofs/testnet/", import.meta.url);
const token = readdirSync(base).find((d) => /^C[A-Z2-7]{55}$/.test(d));
const file = JSON.parse(readFileSync(new URL(`${token}/epoch-1.json`, base), "utf8"));

test("the whole snapshot recomputes to the published root (leaves sorted by holder)", () => {
  const entries = [...file.holders].sort((a, b) => (a.holder < b.holder ? -1 : 1)).map((h) => ({ holder: h.holder, weight: BigInt(h.weight) }));
  assert.equal(mk.toHex(mk.merkleRoot(entries)), file.root);
});

test("every holder's proof leads to the root; a wrong weight or holder does not", () => {
  for (const h of file.holders) {
    const leaf = mk.leafHash(h.holder, BigInt(h.weight));
    assert.equal(mk.toHex(mk.rootFromProof(leaf, h.proof.map(mk.fromHex))), file.root, h.holder);
    assert.notEqual(mk.toHex(mk.rootFromProof(mk.leafHash(h.holder, BigInt(h.weight) + 1n), h.proof.map(mk.fromHex))), file.root);
    assert.ok(mk.entryFor(file, h.holder));
  }
  assert.equal(mk.entryFor(file, "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7"), null);
  const tampered = { ...file, holders: file.holders.map((h, i) => (i === 0 ? { ...h, weight: (BigInt(h.weight) - 1n).toString() } : h)) };
  assert.equal(mk.entryFor(tampered, file.holders[0].holder), null);
});

test("leaf bytes: 'pad-leaf' ‖ ScVal(Address) XDR ‖ i128 big-endian (independent node:crypto)", () => {
  const h = file.holders[0];
  const be = Buffer.alloc(16);
  let x = BigInt.asUintN(128, BigInt(h.weight));
  for (let i = 15; i >= 0; i--) { be[i] = Number(x & 0xffn); x >>= 8n; }
  const want = createHash("sha256").update(Buffer.concat([Buffer.from("pad-leaf"), Buffer.from(new Address(h.holder).toScVal().toXDR()), be])).digest("hex");
  assert.equal(mk.toHex(mk.leafHash(h.holder, BigInt(h.weight))), want);
  assert.equal(mk.toHex(mk.be16(-1n)), "ff".repeat(16));
  assert.equal(mk.toHex(mk.be16(1n)), "00".repeat(15) + "01");
});

test("proofFileProblem checks the file against the chain's root and total", () => {
  const expect = { token: file.token, epoch: 1, root: file.root, totalWeight: BigInt(file.totalWeight) };
  assert.equal(mk.proofFileProblem(file, expect), "");
  assert.match(mk.proofFileProblem(file, { ...expect, root: "00".repeat(32) }), /root/);
  assert.match(mk.proofFileProblem(file, { ...expect, totalWeight: 1n }), /total/);
  assert.match(mk.proofFileProblem(file, { ...expect, epoch: 2 }), /another/);
  assert.equal(mk.proofPath("testnet", file.token, 1), `/stellar-proofs/testnet/${file.token}/epoch-1.json`);
});
