// Volta-family claims on the Elysium bundle page (owner 2026-11-09: "claim dividends and related taxes are not shown
// there .. make sure can claim all dividends for all wallets"). lib/elysium/voltaFees.ts finds a token's Volta fee escrow
// through its pool hook and builds each wallet's withdraw; the page and the every-bundle collector use it.
//   node --test scripts/elysium-volta-fees.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { decodeFunctionData, getAddress, parseAbi } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const v = await import("../lib/elysium/voltaFees.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

const HOOK = "0x3aB88DDc3CF2A012af88B60828edb4553697E5dC", ESC = "0x3D36Beb546E451584736957F97E7EE9D2aCbD9a5", VAULT = "0xB074897161E8b00d97d3F4163f73de12f7B8f4Ba";
const POOL_ID = "0xe100306b2711bb79781c1058a816bc0774b493e3bac869e635a18d57026791a7";
const TOKEN = "0x7f89cc7bc518ea8fa54c09d0de8d2722d957bc26", ZERO = "0x0000000000000000000000000000000000000000";
const pool = { v: "v4", hooks: HOOK, id: POOL_ID, t0: ZERO, t1: TOKEN };
// a stub client answering readContract like the chain did (2026-11-09 reads of Volta $UNIPAD)
const client = (o = {}) => ({ readContract: async ({ functionName, args }) => {
  if (functionName === "pairedTokenFeeEscrow") { if (o.noEscrow) throw new Error("revert"); return o.zeroEscrow ? ZERO : ESC; }
  if (functionName === "feeVault") return VAULT;
  if (functionName === "balances") { const k = args[0].toLowerCase(); if (o.fail?.has(k)) throw new Error("rpc"); return o.owed?.[k] ?? 0n; }
  if (functionName === "balanceOf") return args[1] === 0 ? 21n : 22n;
  throw new Error(functionName);
} });

test("finds the escrow and vault through the pool hook; fees are in the pool's other currency (native HYPE)", async () => {
  const f = await v.voltaFeesOf(client(), TOKEN, pool);
  assert.deepEqual(f, { hook: HOOK, escrow: ESC, vault: VAULT, poolId: POOL_ID, currency: ZERO });
  assert.equal((await v.voltaFeesOf(client(), TOKEN, { ...pool, t0: TOKEN, t1: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" })).currency.toLowerCase(), "0xba876237b0f021a6c6d852d6c26e107997cc5e81", "a WHYPE-paired pool keeps its fees in WHYPE");
});

test("not Volta: no v4 hook, no pool id, a hook without the escrow call, or a zero escrow", async () => {
  assert.equal(await v.voltaFeesOf(client(), TOKEN, { ...pool, v: "v3" }), null);
  assert.equal(await v.voltaFeesOf(client(), TOKEN, { ...pool, hooks: ZERO }), null);
  assert.equal(await v.voltaFeesOf(client(), TOKEN, { ...pool, id: undefined }), null);
  assert.equal(await v.voltaFeesOf(client({ noEscrow: true }), TOKEN, pool), null, "an ElysPad / Boxa hook");
  assert.equal(await v.voltaFeesOf(client({ zeroEscrow: true }), TOKEN, pool), null);
});

test("owed per wallet in input order; a failed read is null (never shown as 0); the vault's two kinds add up", async () => {
  const f = await v.voltaFeesOf(client(), TOKEN, pool);
  const a = "0x1111111111111111111111111111111111111111", b = "0x2222222222222222222222222222222222222222", c = "0x3333333333333333333333333333333333333333";
  assert.deepEqual(await v.readVoltaOwed(client({ owed: { [a]: 5n }, fail: new Set([c]) }), f, [a, b, c]), [5n, 0n, null]);
  assert.equal(await v.voltaVaultHeld(client(), f), 43n);
});

test("each wallet's claim: withdrawFees(currency, itself, unwrap=true) to the escrow, fixed gas (no estimate to fail)", async () => {
  const f = await v.voltaFeesOf(client(), TOKEN, pool);
  const me = getAddress("0x6ea149e7ada095496ba666ee62d874dc58f597cf");
  const tx = v.voltaWithdrawTx(f, me);
  assert.equal(tx.to, ESC); assert.equal(tx.value, 0n); assert.ok(tx.gas >= 60_000n, "55k measured for the unwrap path");
  const d = decodeFunctionData({ abi: parseAbi(["function withdrawFees(address currency, address recipient, bool unwrap)"]), data: tx.data });
  assert.deepEqual(d.args, [ZERO, me, true]);
});

test("the bundle page shows Volta's view, the collector claims Volta escrows and scans by itself; copy rules hold", () => {
  const panel = read("components/elysium/BundleCreatorFees.tsx"), view = read("components/elysium/VoltaClaims.tsx"), all = read("components/elysium/BundleCollectAll.tsx");
  assert.match(panel, /if \(volta\) return/);
  assert.match(view, /claimBurst\(RPC, rows\.map/, "every bundle wallet's claim in one burst");
  assert.match(view, /Holder dividends/); assert.match(view, /only Volta&rsquo;s keepers can pay out/);
  assert.match(all, /voltaWithdrawTx\(v, w\.address\)/); assert.match(all, /autoScanned\.current !== seed/);
  for (const [f, src] of [["VoltaClaims", view], ["BundleCollectAll", all], ["voltaFees", read("lib/elysium/voltaFees.ts")]]) {
    assert.doesNotMatch(src, /[–—]/, `${f}: no em/en dashes`);
    assert.doesNotMatch(src, /Pad/i, `${f}: UniPad brand only`);
  }
});
