#!/usr/bin/env node
// lib/comments.ts: wallet-signed token comments (SIWE-style personal_sign, EVM/EOA).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/comments.ts");

const PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // throwaway test key
const account = privateKeyToAccount(PK);
const WALLET = account.address;
const TOKEN = "0x6982508145454Ce325dDbE47a25d4ec3d2311933";
const CHAIN = "arc-mainnet";
const NOW = 1_791_650_000_000;

const fields = (over = {}) => ({ token: TOKEN, chain: CHAIN, text: "gm trenches", at: NOW, wallet: WALLET, ...over });

test("the signed message names the app, wallet (checksummed), chain, token, time and text", () => {
  const m = c.commentMessage(fields());
  assert.equal(
    m,
    `Pad comment\nwallet: ${WALLET}\nchain: arc-mainnet\ntoken: ${TOKEN}\nat: 1791650000000\n---\ngm trenches`,
  );
  // every bound field changes the message
  assert.notEqual(m, c.commentMessage(fields({ text: "gm trenches " })));
  assert.notEqual(m, c.commentMessage(fields({ at: NOW + 1 })));
  assert.notEqual(m, c.commentMessage(fields({ token: "0x0000000000000000000000000000000000000001" })));
  assert.notEqual(m, c.commentMessage(fields({ chain: "base" })));
});

test("a real signature over the message verifies, within the clock window", async () => {
  const f = fields();
  const sig = await account.signMessage({ message: c.commentMessage(f) });
  assert.equal(await c.verifyCommentSignature(sig, f, NOW), true);
  // just inside the window
  assert.equal(await c.verifyCommentSignature(sig, f, NOW + c.COMMENT_CLOCK_SKEW), true);
});

test("a stale or future timestamp is refused even with a valid signature", async () => {
  const f = fields();
  const sig = await account.signMessage({ message: c.commentMessage(f) });
  assert.equal(await c.verifyCommentSignature(sig, f, NOW + c.COMMENT_CLOCK_SKEW + 1), false);
  assert.equal(await c.verifyCommentSignature(sig, f, NOW - c.COMMENT_CLOCK_SKEW - 1), false);
});

test("a tampered field, a different signer, or a malformed blob all fail closed", async () => {
  const f = fields();
  const sig = await account.signMessage({ message: c.commentMessage(f) });
  // text changed after signing
  assert.equal(await c.verifyCommentSignature(sig, fields({ text: "wen moon" }), NOW), false);
  // claims a different author than the key that signed
  assert.equal(await c.verifyCommentSignature(sig, fields({ wallet: "0x0000000000000000000000000000000000000002" }), NOW), false);
  // garbage signatures
  assert.equal(await c.verifyCommentSignature("0x1234", f, NOW), false);
  assert.equal(await c.verifyCommentSignature(undefined, f, NOW), false);
  assert.equal(await c.verifyCommentSignature(sig, fields({ wallet: "not-an-address" }), NOW), false);
});
