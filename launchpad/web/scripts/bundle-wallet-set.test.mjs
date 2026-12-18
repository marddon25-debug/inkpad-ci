// Bundle wallet management (owner 2026-10-30): change the wallets a bundle uses, add more, swap out even the platform
// defaults, and reach every old wallet. lib/bundleWalletSet.ts keeps only WHICH wallets (ids), never keys; imported keys
// persist only encrypted and only on opt-in (lib/bundleVault.ts). The derivation itself is unchanged (pinned here too).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const S = await import("../lib/bundleWalletSet.ts");
const V = await import("../lib/bundleVault.ts");
const D = await import("../lib/bundleDerive.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const MAX = 300;

test("no stored set: Build N picks the platform defaults #1..#N - the old behaviour", () => {
  const { set, ids } = S.buildIds(S.emptySet(), 5, MAX);
  assert.deepEqual(ids, ["t0", "t1", "t2", "t3", "t4"]);
  assert.deepEqual(set.active, ids); assert.equal(set.next, 5);
});

test("recovered wallets join; Add gives fresh never-used wallets; Build reuses active, then fresh", () => {
  let s = S.ensure(S.emptySet(), ["t0", "t1", "t7", "l3"], MAX);
  assert.deepEqual(s.active, ["t0", "t1", "t7", "l3"]); assert.equal(s.next, 8, "next is past every launch index seen");
  const a = S.addFresh(s, 2, MAX); s = a.set;
  assert.deepEqual(a.added, ["t8", "t9"]);
  const b = S.buildIds(s, 6, MAX);
  assert.deepEqual(b.ids, ["t0", "t1", "t7", "t8", "t9", "t10"], "legacy and imported wallets are never Build targets");
});

test("archive swaps wallets out (never forgotten); Build skips them; restore brings them back", () => {
  let s = S.buildIds(S.emptySet(), 5, MAX).set;
  s = S.archive(s, ["t1", "t3", "t99"]);
  assert.deepEqual(s.active, ["t0", "t2", "t4"]); assert.deepEqual(s.archived, ["t1", "t3"]);
  assert.deepEqual(S.everIds(s).sort(), ["t0", "t1", "t2", "t3", "t4"]);
  const b = S.buildIds(s, 5, MAX);
  assert.deepEqual(b.ids, ["t0", "t2", "t4", "t5", "t6"], "a swapped-out wallet is not funded again");
  const r = S.restore(b.set, ["t1"], MAX);
  assert.deepEqual(r.restored, ["t1"]); assert.ok(!r.set.archived.includes("t1")); assert.ok(r.set.active.includes("t1"));
  // ensure() never pulls an archived wallet back on its own (Recover finds funds there: it stays archived, shown with them)
  assert.deepEqual(S.ensure(r.set, ["t3"], MAX), r.set);
});

test("restore by number reaches ANY derived wallet, even one never handed out", () => {
  const r = S.restore(S.emptySet(), ["t41"], MAX);
  assert.deepEqual(r.set.active, ["t41"]); assert.equal(r.set.next, 42);
  assert.equal(S.scanCount(r.set, 300), 300);
  assert.equal(S.scanCount({ ...r.set, next: 420 }, 300), 420, "Recover scans every index ever handed out");
});

test("use the platform defaults again: #1..#N active, the rest archived", () => {
  let s = S.ensure(S.emptySet(), ["t5", "t6", "x0x" + "ab".repeat(20), "t1"], MAX);
  s = S.defaultsSet(s, 3, MAX);
  assert.deepEqual(s.active, ["t0", "t1", "t2"]);
  assert.deepEqual(s.archived.sort(), ["t5", "t6", "x0x" + "ab".repeat(20)].sort());
});

test("caps: active never passes max; overflow from a recover lands in archived (still reachable)", () => {
  const ids = Array.from({ length: 310 }, (_, i) => `t${i}`);
  const s = S.ensure(S.emptySet(), ids, MAX);
  assert.equal(s.active.length, 300); assert.equal(s.archived.length, 10);
  assert.equal(S.addFresh(s, 5, MAX).added.length, 0);
  assert.equal(S.restore(s, ["t305"], MAX).restored.length, 0);
});

test("parseSet: corrupt, foreign or hostile values become a clean set, never a throw", () => {
  for (const raw of ["", "{", "null", "[]", 42, { active: "t1" }, { active: [1, "t-1", "t01", "q1", "x0xnothex", "t1000001"] }]) {
    const s = S.parseSet(raw);
    assert.deepEqual(s.active, []); assert.equal(s.v, 1);
  }
  const s = S.parseSet(JSON.stringify({ active: ["t2", "t2", "l0"], archived: ["t2", "t9"], next: -5 }));
  assert.deepEqual(s.active, ["t2", "l0"]); assert.deepEqual(s.archived, ["t9"]); assert.equal(s.next, 10);
  assert.deepEqual(S.parseSet(S.serializeSet(s)), s);
});

test("the stored set holds ids only - no key material, per chain/owner/token", () => {
  const seed = `0x${"11".repeat(32)}`;
  const tok = "0x" + "cd".repeat(20);
  const w = D.deriveBundleWalletsFor(seed, tok, 3);
  const s = S.buildIds(S.emptySet(), 3, MAX).set;
  const json = S.serializeSet(s);
  for (const x of w) assert.ok(!json.includes(x.secret.slice(2, 20)), "no key in storage");
  assert.equal(S.setKey("arc-mainnet", "0xAbC" + "0".repeat(37), tok.toUpperCase().replace("0X", "0x")), `bundle:set:v1:arc-mainnet:0xabc${"0".repeat(37)}:${tok}`);
  assert.equal(S.idLabel("t0"), "#1"); assert.equal(S.idLabel("l4"), "old #5"); assert.equal(S.idLabel("x0x" + "ab".repeat(20)), "imported");
});

test("derivation unchanged: t<i> is deriveBundleKeyFor(seed, token, i), l<i> is the legacy key", () => {
  const seed = `0x${"22".repeat(32)}`, tok = "0x" + "ef".repeat(20);
  assert.equal(D.deriveBundleKeyFor(seed, tok, 7), D.deriveBundleWalletsFor(seed, tok, 8)[7].secret);
  assert.equal(D.deriveBundleKey(seed, 3), D.deriveBundleWallets(seed, 4)[3].secret);
  assert.deepEqual(S.parseId("t7"), { kind: "t", index: 7 });
  assert.deepEqual(S.parseId("l3"), { kind: "l", index: 3 });
});

test("vault: imported keys round-trip only under the same seed; the blob is ciphertext", async () => {
  const seed = `0x${"33".repeat(32)}`, other = `0x${"44".repeat(32)}`;
  const keys = [{ address: "0x" + "12".repeat(20), secret: `0x${"ab".repeat(32)}` }];
  const blob = await V.sealVault(seed, keys);
  const json = JSON.stringify(blob);
  assert.ok(!json.includes("abab"), "no plaintext key");
  assert.deepEqual(await V.openVault(seed, json), keys);
  assert.equal(await V.openVault(other, json), null, "another wallet's seed opens nothing");
  assert.equal(await V.openVault(seed, "{bad"), null);
  assert.equal(await V.openVault(seed, { ...blob, ct: blob.ct.slice(0, -4) + "AAAA" }), null, "tampering is refused");
  assert.notEqual((await V.sealVault(seed, keys)).iv, blob.iv, "fresh IV each seal");
  assert.equal(V.vaultKey("0xABC"), "bundle:vault:v1:0xabc");
});

test("the dashboard persists ids only and imported keys only through the vault", () => {
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /localStorage\.setItem\(setKey\(/);
  assert.match(dash, /serializeSet\(/);
  assert.match(dash, /sealVault\(seed, /);
  assert.ok(!/localStorage\.setItem\([^)]*secret/.test(dash), "no key written to storage in the clear");
  const mgr = src("components/bundle/BundleWalletManager.tsx");
  assert.match(mgr, /Archived/);
});
