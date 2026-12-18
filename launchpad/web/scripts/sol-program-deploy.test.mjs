#!/usr/bin/env node
// THE SOLANA PROGRAM DEPLOY ENGINE, OFFLINE (lib/sol/programDeploy.ts): the loader and system instruction bytes
// are the upgradeable loader's own layouts, the shipped program is the build the page will insist on, the costs
// are the cluster's rent formula, and the throwaway keys survive a save/restore. No validator, wallet or network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const D = await import("../lib/sol/programDeploy.ts");
const S = await import("../lib/sol/padSol.ts");
const { SOL_PROGRAM } = await import("../lib/generated/solProgram.ts");
const { AccountRole } = await import("@solana/kit");

const A = "11111111111111111111111111111112", B = "SysvarRent111111111111111111111111111111111", C = "SysvarC1ock11111111111111111111111111111111";
const hex = (b) => Buffer.from(b).toString("hex");

test("the shipped program is the file the generated hash names", () => {
  const so = readFileSync(new URL("../public/sol/pad_launch.so", import.meta.url));
  assert.equal(so.length, SOL_PROGRAM.bytes);
  assert.equal(createHash("sha256").update(so).digest("hex"), SOL_PROGRAM.sha256);
  assert.equal(so.subarray(0, 4).toString("hex"), "7f454c46"); // an ELF
});

test("loader instructions carry the upgradeable loader's tags and layouts", () => {
  assert.equal(hex(D.ix.initBuffer(A, B).data), "00000000");
  const w = D.ix.write(A, B, 3000, new Uint8Array([1, 2, 3]));
  assert.equal(hex(w.data), "01000000" + "b80b0000" + "0300000000000000" + "010203"); // tag, offset u32, vec len u64, bytes
  assert.deepEqual(w.accounts.map((x) => x.role), [AccountRole.WRITABLE, AccountRole.READONLY_SIGNER]);
  const d = D.ix.deploy(A, B, C, A, B, 186728);
  assert.equal(hex(d.data), "02000000" + "68d9020000000000");
  assert.equal(d.accounts.length, 8);
  assert.deepEqual(d.accounts.slice(4, 7).map((x) => x.address), [D.RENT_SYSVAR, D.CLOCK_SYSVAR, S.SYSTEM_PROGRAM]);
  assert.equal(d.accounts[0].role, AccountRole.WRITABLE_SIGNER);
  assert.equal(d.accounts[7].role, AccountRole.READONLY_SIGNER);
  assert.equal(d.programAddress, S.LOADER_V3_PROGRAM);
  // SetAuthority: a new authority account when moving, NONE when making the program immutable
  assert.equal(hex(D.ix.setAuthority(A, B, C).data), "04000000");
  assert.equal(D.ix.setAuthority(A, B, C).accounts.length, 3);
  assert.equal(D.ix.setAuthority(A, B, null).accounts.length, 2);
  assert.equal(hex(D.ix.closeBuffer(A, B, C).data), "05000000");
});

test("system instructions: create account and transfer", () => {
  const c = D.ix.createAccount(A, B, 1_000_000n, 36, S.LOADER_V3_PROGRAM);
  assert.equal(hex(c.data).slice(0, 8 + 16 + 16), "00000000" + "40420f0000000000" + "2400000000000000");
  assert.equal(c.data.length, 4 + 8 + 8 + 32);
  assert.deepEqual(c.accounts.map((x) => x.role), [AccountRole.WRITABLE_SIGNER, AccountRole.WRITABLE_SIGNER]);
  assert.equal(hex(D.ix.transfer(A, B, 5n).data), "02000000" + "0500000000000000");
});

test("a write transaction fits one packet, and the costs follow the rent formula", () => {
  // 64 (signature) + 1 + 3 (header) + 1 + 3*32 (keys) + 32 (blockhash) + 1 + (1 + 1 + 2 + 2 + 16 + chunk) <= 1232
  assert.ok(64 + 1 + 3 + 1 + 96 + 32 + 1 + 22 + D.WRITE_CHUNK <= S.MAX_TX_BYTES);
  assert.equal(D.rentFor(0), 890_880n); // the cluster's known minimum for an empty account
  const len = SOL_PROGRAM.bytes;
  assert.equal(Math.ceil(len / D.WRITE_CHUNK), 187);
  const stays = D.rentFor(D.PROGRAMDATA_META + len) + D.rentFor(D.PROGRAM_ACCOUNT_LEN);
  assert.ok(stays > 1_290_000_000n && stays < 1_320_000_000n, String(stays)); // about 1.30 SOL
  assert.ok(D.writerFloat(len) >= 187n * 5000n * 3n);
});

test("the throwaway keys survive a save and restore with the same addresses", async () => {
  const k = await D.newDeployKeys();
  const a = await D.addrsOf(k);
  const back = await D.addrsOf(await D.restoreKeys(await D.serializeKeys(k)));
  assert.deepEqual(back, a);
  assert.equal(new Set([a.writer, a.buffer, a.program, a.programData]).size, 4);
  assert.equal(a.programData, await S.programDataPda(a.program));
});

test("the checks fail closed: wrong bytes, wrong authority, wrong admin, paused", () => {
  const a = { writer: A, buffer: A, program: B, programData: C };
  const cfg = { bump: 1, paused: false, admin: A, pendingAdmin: A, treasury: B, feeBps: 100n, creatorShareBps: 0n, createFee: 0n, graduationFee: 0n, launchCount: 0n, platformSupplyBps: 50n };
  const good = { stage: "initialized", missing: [], upgradeAuthority: A, immutable: false, bytesMatch: true, config: cfg };
  const failed = (s) => D.deployChecks(s, a, A, B, { feeBps: 100n }).filter((c) => !c.ok).map((c) => c.label);
  assert.deepEqual(failed(good), []);
  assert.deepEqual(failed({ ...good, bytesMatch: false }), ["Deployed bytes equal the shipped build"]);
  assert.deepEqual(failed({ ...good, upgradeAuthority: C }), ["Upgrade authority is your wallet"]);
  assert.deepEqual(failed({ ...good, config: { ...cfg, admin: C } }), ["Config admin is your wallet"]);
  assert.deepEqual(failed({ ...good, config: { ...cfg, paused: true } }), ["Not paused"]);
  assert.deepEqual(failed({ ...good, config: { ...cfg, treasury: C } }), ["Treasury"]);
  assert.ok(failed({ ...good, stage: "deployed", config: null }).includes("Config initialized"));
});
