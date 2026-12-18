// Starknet wallet generation (lib/starknet/walletGen.ts): deterministic from one seed, real OZ account addresses,
// encrypted export that round-trips and refuses a wrong password, key import that names a mismatched address.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register, createRequire } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const G = await import("../lib/starknet/walletGen.ts");
const { ec, hash } = createRequire(import.meta.url)("starknet");
const SEED = "0x" + "11".repeat(32);

test("same seed, same wallets; different index or seed, different wallets", () => {
  const a = G.snWallets(SEED, 0, 5), b = G.snWallets(SEED, 0, 5);
  assert.deepEqual(a, b);
  assert.equal(new Set(a.map((w) => w.address)).size, 5);
  assert.notEqual(G.snWalletAt("0x" + "22".repeat(32), 0).address, a[0].address);
  assert.deepEqual(G.snWallets(SEED, 3, 2), a.slice(3, 5));
  assert.throws(() => G.snWalletAt("0x12", 0));
  assert.equal(G.snWallets(SEED, 0, 10_000).length, G.SN_GEN_MAX);
});

test("each address is the OpenZeppelin account of its key (what deploy_account will create)", () => {
  for (const w of G.snWallets(SEED, 0, 3)) {
    const pub = ec.starkCurve.getStarkKey(w.privateKey);
    assert.equal(BigInt(hash.calculateContractAddressFromHash(pub, G.SN_OZ_ACCOUNT_CLASS, [pub], 0)), BigInt(w.address));
    assert.equal(w.address.length, 66);
  }
});

test("encrypted export round-trips; a wrong password or a short one is refused", async () => {
  const rows = G.snWallets(SEED, 0, 4);
  const f = await G.encryptWallets(rows, "correct horse battery");
  assert.equal(f.count, 4);
  assert.ok(!JSON.stringify(f).includes(rows[0].privateKey.slice(2, 20)), "no key in clear");
  assert.deepEqual((await G.decryptWallets(f, "correct horse battery")).map((w) => w.address), rows.map((w) => w.address));
  await assert.rejects(G.decryptWallets(f, "wrong password!!"), /Wrong password/);
  await assert.rejects(G.encryptWallets(rows, "short"), /10 characters/);
});

test("key import: bare keys or address,key lines; a non-OZ (Argent/Braavos) address is named, not guessed", () => {
  const [w0, w1] = G.snWallets(SEED, 0, 2);
  const ok = G.importKeys(`address,private_key\n${w0.privateKey}\n${w1.address},${w1.privateKey}`);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.wallets.map((w) => w.address), [w0.address, w1.address]);
  const bad = G.importKeys(`${w0.address},${w1.privateKey}\nnot a key`);
  assert.equal(bad.wallets.length, 0);
  assert.match(bad.errors[0], /Line 1: that key's OpenZeppelin account/);
  assert.match(bad.errors[1], /Line 2: no private key/);
  assert.ok(G.walletsCsv([w0]).includes(w0.privateKey) && !G.addressesCsv([w0]).includes(w0.privateKey));
});
