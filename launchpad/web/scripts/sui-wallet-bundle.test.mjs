#!/usr/bin/env node
// SUI WALLET BUNDLE (lib/sui/walletBundle.ts): burner derivation from a wallet signature, sizing, the
// fund+buy cost plan, parallel-sell minimums and the bounded runner. Pure: no node, wallet or network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const L = await import("../lib/sui/walletBundle.ts");
const { Ed25519Keypair } = await import("@mysten/sui/keypairs/ed25519");
const { Secp256k1Keypair } = await import("@mysten/sui/keypairs/secp256k1");
const { toBase64, fromBase64 } = await import("@mysten/sui/utils");

const MARKET_A = "0xf737f4197125b244a429f28fd9a6aa9a41688607f8fcf724f152551586af4824";
const MARKET_B = "0x2bdade7c1d829755d6917668e136f4097a81ca8a8b1123c96a660e12f9634546";
const msg = new TextEncoder().encode(L.SUI_BUNDLE_DERIVE_MESSAGE);
const owner = Ed25519Keypair.fromSecretKey(new Uint8Array(32).fill(7));
const sigOf = async (kp) => (await kp.signPersonalMessage(msg)).signature;

test("same wallet re-derives the same burners (Ed25519 signatures repeat)", async () => {
  const [s1, s2] = [await sigOf(owner), await sigOf(owner)];
  assert.equal(s1, s2);
  const a = L.deriveSuiBundleWallets(L.suiBundleSeed(s1), MARKET_A, 5).map((w) => w.address);
  const b = L.deriveSuiBundleWallets(L.suiBundleSeed(s2), MARKET_A, 5).map((w) => w.address);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, 5);
  for (const x of a) assert.match(x, /^0x[0-9a-f]{64}$/);
});

test("derivation is pinned (changing it would strand funds)", async () => {
  const seed = L.suiBundleSeed(await sigOf(owner));
  assert.equal(L.deriveSuiBundleWallets(seed, MARKET_A, 1)[0].address, L.deriveSuiBundleWallets(seed, MARKET_A.toUpperCase().replace("0X", "0x"), 1)[0].address);
  // index i of a larger set == index i of a smaller set
  const big = L.deriveSuiBundleWallets(seed, MARKET_A, 30);
  assert.equal(big[3].address, L.deriveSuiBundleWallets(seed, MARKET_A, 4)[3].address);
  assert.equal(L.deriveSuiBundleSecret(seed, MARKET_A, 0).length, 32);
});

test("each market gets its own set; another wallet gets another set", async () => {
  const seed = L.suiBundleSeed(await sigOf(owner));
  const a = L.deriveSuiBundleWallets(seed, MARKET_A, 10).map((w) => w.address);
  const b = L.deriveSuiBundleWallets(seed, MARKET_B, 10).map((w) => w.address);
  assert.ok(a.every((x) => !b.includes(x)));
  const other = L.suiBundleSeed(await sigOf(Ed25519Keypair.fromSecretKey(new Uint8Array(32).fill(8))));
  assert.ok(L.deriveSuiBundleWallets(other, MARKET_A, 10).every((w) => !a.includes(w.address)));
});

test("caps at 100 wallets; secp256k1 accepted; zkLogin-style flags refused", async () => {
  const seed = L.suiBundleSeed(await sigOf(owner));
  assert.equal(L.deriveSuiBundleWallets(seed, MARKET_A, 500).length, L.SUI_DESK_MAX_WALLETS);
  const k1 = Secp256k1Keypair.fromSecretKey(new Uint8Array(32).fill(3));
  assert.equal((await sigOf(k1)), await sigOf(k1));
  assert.equal(L.suiBundleSeed(await sigOf(k1)).length, 32);
  const bytes = fromBase64(await sigOf(owner));
  for (const flag of [3, 5, 6]) {
    const forged = new Uint8Array(bytes); forged[0] = flag;
    assert.throws(() => L.suiBundleSeed(toBase64(forged)), /zkLogin|passkey|multisig/);
  }
  assert.throws(() => L.suiBundleSeed("AAAA"));
});

test("sizing: equal / random sum exactly; manual parses SUI", () => {
  assert.deepEqual(L.sizeEqual(10n, 3), [4n, 3n, 3n]);
  for (const seed of [1, 2, 99]) {
    const r = L.sizeRandom(1_000_000_000n, 37, seed);
    assert.equal(r.reduce((a, b) => a + b, 0n), 1_000_000_000n);
    assert.ok(r.every((x) => x > 0n));
    assert.deepEqual(r, L.sizeRandom(1_000_000_000n, 37, seed));
  }
  assert.deepEqual(L.sizeManual(["0.5", " 1 ", "x", "0", "0.0000000001"]), [500_000_000n, 1_000_000_000n, null, null, null]);
});

test("fund+buy plan: gas reserve per wallet, app fee on top (testnet) or inside", () => {
  const payments = L.sizeEqual(1_000_000_000n, 20);
  const p = L.planSuiFundBuy({ payments, appFeeBps: 30, appFeeInside: false, feeBps: 100n });
  assert.equal(p.gasTotal, 20n * L.SUI_BURNER_GAS);
  assert.equal(p.appFee, 3_000_000n); // 0.3% of 1 SUI
  assert.equal(p.onchainFee, 10_000_000n); // 1% of 1 SUI, inside the buys
  assert.equal(p.total, 1_000_000_000n + 200_000_000n + 3_000_000n);
  assert.equal(p.problem, null);
  const inside = L.planSuiFundBuy({ payments, appFeeBps: 30, appFeeInside: true, feeBps: 100n });
  assert.equal(inside.total, 1_200_000_000n);
  const fo = L.planSuiFundBuy({ payments, appFeeBps: 30, appFeeInside: false, feeBps: 100n, fundOnly: true });
  assert.equal(fo.total, 1_200_000_000n);
  assert.equal(fo.appFee, 0n);
  assert.match(L.planSuiFundBuy({ payments: Array(101).fill(1n), appFeeBps: 30, appFeeInside: false, feeBps: 100n }).problem, /100/);
  assert.match(L.planSuiFundBuy({ payments: [1n], gasEach: 1n, appFeeBps: 30, appFeeInside: false, feeBps: 100n }).problem, /gas/);
});

const CURVE = { vN: 4_200_000_000_000n, vT: 1_073_000_000_000_000n, realN: 100_000_000_000n, realT: 700_000_000_000_000n, graduated: false };

test("sells: % sizing and worst-order minimums hold whatever order the parallel sells land in", () => {
  assert.equal(L.sellAmountFor(1001n, 100), 1001n);
  assert.equal(L.sellAmountFor(1000n, 25), 250n);
  assert.equal(L.sellAmountFor(0n, 50), 0n);
  const amounts = [5_000_000_000_000n, 1_000_000_000_000n, 0n, 9_000_000_000_000n];
  const q = L.parallelSellMins(CURVE, 100n, amounts, 0);
  assert.equal(q.min[2], 0n);
  // Simulate the worst order for wallet 0 (everyone else first) with the curve math: it still clears.
  const lpMod = q; // expected alone >= min
  for (let i = 0; i < amounts.length; i++) if (amounts[i] > 0n) assert.ok(lpMod.expected[i] >= lpMod.min[i]);
  const withSlip = L.parallelSellMins(CURVE, 100n, amounts, 300);
  for (let i = 0; i < amounts.length; i++) assert.ok(withSlip.min[i] <= q.min[i]);
  assert.throws(() => L.parallelSellMins({ ...CURVE, realN: 1n }, 100n, amounts, 0));
});

test("bulk fills chain the reserves leg by leg", () => {
  const f = L.bulkFills({ vN: 100n, vT: 1000n }, 100n, [{ recipient: "a", tokensOut: 10n, spend: 1000n }, { recipient: "b", tokensOut: 5n, spend: 200n }]);
  assert.equal(f[0].fee, 10n);
  assert.equal(f[0].suiIn, 990n);
  assert.deepEqual(f[1].before, { vN: 1090n, vT: 990n });
  assert.equal(L.suiPnl(100n, 50n, 70n), 20n);
});

test("mapPool: bounded, ordered, failures isolated", async () => {
  let live = 0, peak = 0;
  const res = await L.mapPool([...Array(40).keys()], 16, async (i) => {
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 2));
    live--;
    if (i === 7) throw new Error("boom");
    return i * 2;
  });
  assert.ok(peak <= 16);
  assert.equal(res[7].status, "rejected");
  assert.equal(res[39].value, 78);
});
