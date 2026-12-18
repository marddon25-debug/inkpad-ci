#!/usr/bin/env node
// lib/community.ts: token communities (wallet-signed membership) and buy alerts.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/community.ts");

const W = "0x1111111111111111111111111111111111111111";
const W2 = "0x2222222222222222222222222222222222222222";
const T0 = 1_791_650_000_000;
const fresh = () => ({ chain: "ethereum", token: "0xabc", symbol: "", members: {}, left: {}, recent: [] });

test("community ids are canonical per chain, and only for tokens the terminal serves", () => {
  assert.equal(c.communityId("ethereum", "0x6982508145454Ce325dDbE47a25d4ec3d2311933").key, "ethereum|0x6982508145454ce325ddbe47a25d4ec3d2311933");
  assert.equal(c.communityId("sui-mainnet", "0x2::sui::SUI").token, "0x" + "0".repeat(63) + "2::sui::SUI");
  assert.equal(c.communityId("starknet", "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d").token, "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
  assert.equal(c.communityId("solana", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN").token, "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
  assert.equal(c.communityId("ton", "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs").key, "ton|EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs");
  for (const [ch, tk] of [["nowhere", "0x6982508145454Ce325dDbE47a25d4ec3d2311933"], ["ethereum", "0x123"], ["solana", "0xabc"], ["sui", "0x2::sui::SUI"]]) {
    assert.equal(c.communityId(ch, tk), null, `${ch} ${tk}`);
  }
});

test("the signed message names the action, wallet (checksummed), chain, token and time", () => {
  const m = c.communityMessage({ wallet: W, chain: "ethereum", token: "0xabc", action: "join", at: T0 });
  assert.equal(m, "Pad community join\nwallet: 0x1111111111111111111111111111111111111111\nchain: ethereum\ntoken: 0xabc\nat: 1791650000000\nNo transaction, no gas: this only records your membership.");
  assert.notEqual(m, c.communityMessage({ wallet: W, chain: "ethereum", token: "0xabc", action: "leave", at: T0 }));
});

test("join and leave change the count once; repeats are no-ops", () => {
  let s = fresh();
  let r = c.applyAction(s, { wallet: W, action: "join", at: T0, symbol: "PEPE" }, T0);
  assert.equal(r.changed, true);
  assert.equal(Object.keys(r.next.members).length, 1);
  assert.equal(r.next.symbol, "PEPE");
  assert.equal(r.next.recent[0].wallet, W);
  // Casing is normalised by memberId before applyAction ever sees an id.
  r = c.applyAction(r.next, { wallet: c.memberId("evm", "0x" + "1".repeat(40)), action: "join", at: T0 + 1 }, T0 + 1);
  assert.equal(r.changed, false); // already a member
  r = c.applyAction(r.next, { wallet: W2, action: "join", at: T0 + 2 }, T0 + 2);
  assert.equal(Object.keys(r.next.members).length, 2);
  assert.equal(r.next.recent[0].wallet, W2); // newest first
  r = c.applyAction(r.next, { wallet: W, action: "leave", at: T0 + 3 }, T0 + 3);
  assert.equal(r.changed, true);
  assert.deepEqual(Object.keys(r.next.members), [W2.toLowerCase()]);
  assert.equal(c.applyAction(r.next, { wallet: W, action: "leave", at: T0 + 4 }, T0 + 4).changed, false);
});

test("replays: an old join cannot undo a later leave, an old leave cannot undo a later join", () => {
  let s = c.applyAction(fresh(), { wallet: W, action: "join", at: T0 }, T0).next;
  s = c.applyAction(s, { wallet: W, action: "leave", at: T0 + 10 }, T0 + 10).next;
  assert.throws(() => c.applyAction(s, { wallet: W, action: "join", at: T0 }, T0 + 20), /older than your last leave/);
  s = c.applyAction(s, { wallet: W, action: "join", at: T0 + 30 }, T0 + 30).next;
  assert.throws(() => c.applyAction(s, { wallet: W, action: "leave", at: T0 + 10 }, T0 + 40), /older than your join/);
});

test("tombstones are pruned once no replay could beat them", () => {
  let s = c.applyAction(fresh(), { wallet: W, action: "join", at: T0 }, T0).next;
  s = c.applyAction(s, { wallet: W, action: "leave", at: T0 + 1 }, T0 + 1).next;
  assert.ok(W.toLowerCase() in s.left);
  s = c.applyAction(s, { wallet: W2, action: "join", at: T0 + c.COMMUNITY_CLOCK_SKEW + 10 }, T0 + c.COMMUNITY_CLOCK_SKEW + 10).next;
  assert.deepEqual(s.left, {});
});

test("a full community refuses new members with 409", () => {
  const s = fresh();
  for (let i = 0; i < c.MAX_MEMBERS; i++) s.members["0x" + i.toString(16).padStart(40, "0")] = T0;
  try {
    c.applyAction(s, { wallet: W, action: "join", at: T0 }, T0);
    assert.fail("should refuse");
  } catch (e) {
    assert.equal(e.status, 409);
  }
});

test("symbols are bounded and stripped; alert prefs parse defensively", () => {
  assert.equal(c.cleanSymbol("<b>PEPE</b>\u0007"), "bPEPE/b");
  assert.equal(c.cleanSymbol("x".repeat(80)).length, c.MAX_SYMBOL);
  assert.deepEqual(c.parseAlertPrefs('{"on":true,"minUsd":250}'), { on: true, minUsd: 250 });
  assert.deepEqual(c.parseAlertPrefs('{"on":"yes","minUsd":-5}'), { on: false, minUsd: 100 });
  assert.deepEqual(c.parseAlertPrefs(null), { on: false, minUsd: 100 });
});

test("new-buy alerts: buys only, after `since`, at or above the size, never twice", () => {
  const t = (o) => ({ time: 100, side: "buy", valueUsd: 500, txHash: "0xa", ...o });
  const trades = [t({}), t({ side: "sell" }), t({ time: 50 }), t({ valueUsd: 99, txHash: "0xb" }), t({ txHash: "0xc", time: 101 })];
  const seen = new Set();
  const first = c.newBuys(trades, 60, 100, seen);
  assert.deepEqual(first.map((x) => x.txHash), ["0xa", "0xc"]);
  first.forEach((x) => seen.add(c.tradeKey(x)));
  assert.deepEqual(c.newBuys(trades, 60, 100, seen), []);
});

// ── wallets of every kind ─────────────────────────────────────────────────────────────────────

const SOL = "BpvbHpuzZTdFUQW3DshNaqqHJwCBBH1dWVn9Tn5hGbbK";
const HEX64 = "0xafcd7bd4abbee257a8e6eba49668ca573f6489eb19d4c6ef82eb41d4e55292e7";

test("member ids per wallet kind; a Sui and a Starknet id never collide", async () => {
  assert.equal(c.memberId("evm", "0xAbCdEf0000000000000000000000000000000001"), "0xabcdef0000000000000000000000000000000001");
  assert.equal(c.memberId("solana", SOL), `sol:${SOL}`);
  assert.equal(c.memberId("solana", SOL.toLowerCase()), `sol:${SOL.toLowerCase()}`); // base58 case is kept (a different key)
  assert.equal(c.memberId("sui", "0x2"), "sui:0x" + "0".repeat(63) + "2");
  assert.equal(c.memberId("starknet", "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), "stark:0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
  assert.notEqual(c.memberId("sui", HEX64), c.memberId("starknet", HEX64));
  for (const [k, a] of [["evm", SOL], ["solana", HEX64], ["sui", SOL], ["starknet", "nope"]]) assert.equal(c.memberId(k, a), "", `${k} ${a}`);
  assert.deepEqual(c.parseMemberId(`sol:${SOL}`), { kind: "solana", address: SOL });
  const { getAddress } = await import("viem");
  assert.equal(c.memberDisplay("0xabcdef0000000000000000000000000000000001"), getAddress("0xabcdef0000000000000000000000000000000001")); // EIP-55
  assert.equal(c.memberDisplay(c.memberId("sui", HEX64)), HEX64);
});

test("non-EVM messages name the wallet type; the EVM one is unchanged", () => {
  const sol = c.communityMessage({ wallet: SOL, walletKind: "solana", chain: "solana", token: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", action: "join", at: T0 });
  assert.match(sol, new RegExp(`^Pad community join\nwallet: ${SOL}\nwallet type: solana\nchain: solana\n`));
  assert.ok(!c.communityMessage({ wallet: W, chain: "ethereum", token: "0xabc", action: "join", at: T0 }).includes("wallet type"));
  assert.throws(() => c.communityMessage({ wallet: SOL, walletKind: "sui", chain: "solana", token: "x", action: "join", at: T0 }), /not a Sui address/);
});

test("Starknet typed data: SNIP-12 rev 1, a felt-sized digest of the exact text", () => {
  const text = c.communityMessage({ wallet: HEX64, walletKind: "starknet", chain: "starknet", token: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", action: "join", at: T0 });
  const td = c.starknetTypedData(text, "join", "starknet");
  assert.equal(td.domain.revision, "1");
  assert.equal(td.primaryType, "Membership");
  assert.match(td.message.digest, /^0x[0-9a-f]{62}$/); // 31 bytes: below the field prime
  assert.equal(td.message.action, "community join");
  assert.notEqual(c.starknetTypedData(text + " ", "join", "starknet").message.digest, td.message.digest);
  assert.ok(c.starknetTypedData(text, "join", "a-very-long-chain-key-over-31-characters").message.community.length <= 31);
});

test("applyAction keeps base58 ids exactly as given", () => {
  const id = c.memberId("solana", SOL);
  const r = c.applyAction(fresh(), { wallet: id, action: "join", at: T0 }, T0);
  assert.deepEqual(Object.keys(r.next.members), [id]);
  assert.equal(r.next.recent[0].wallet, id);
});

test("Aptos member ids are their own namespace (an Aptos and a Sui address can be the same hex)", () => {
  assert.equal(c.memberId("aptos", "0x1"), "apt:0x" + "0".repeat(63) + "1");
  assert.notEqual(c.memberId("aptos", HEX64), c.memberId("sui", HEX64));
  assert.equal(c.memberId("aptos", SOL), "");
  assert.deepEqual(c.parseMemberId(c.memberId("aptos", HEX64)), { kind: "aptos", address: HEX64 });
  assert.match(c.communityMessage({ wallet: HEX64, walletKind: "aptos", chain: "aptos-mainnet", token: "0x1::aptos_coin::AptosCoin", action: "join", at: T0 }), /\nwallet type: aptos\n/);
});

test("Aptos full message: AIP-62 shape around OUR text, message and nonce last", () => {
  const text = c.communityMessage({ wallet: HEX64, walletKind: "aptos", chain: "aptos-mainnet", token: "0x1::aptos_coin::AptosCoin", action: "join", at: T0 });
  const n = String(T0);
  const body = `message: ${text}\nnonce: ${n}`;
  assert.ok(c.aptosMessageOk(`APTOS\n${body}`, text, n));
  assert.ok(c.aptosMessageOk(`APTOS\naddress: ${HEX64}\napplication: https://0xvault.dev\nchainId: 1\n${body}`, text, n));
  assert.ok(c.aptosMessageOk(`APTOS\napplication: https://0xvault.dev\n${body}`, text, n));
  for (const bad of [
    body, // no APTOS prefix
    `APTOS\n${body}x`, // trailing bytes
    `APTOS\nmessage: ${text}\nnonce: ${T0 + 1}`, // another nonce
    `APTOS\nchainId: 1\naddress: ${HEX64}\n${body}`, // wrong order
    `APTOS\nnote: hi\n${body}`, // unknown field
    `APTOS\naddress: ${HEX64}${body}`, // missing newline
    `APTOS\nmessage: Pad community leave\n${body}`, // smuggled extra line
    null,
  ]) assert.equal(c.aptosMessageOk(bad, text, n), false, String(bad).slice(0, 60));
  assert.equal(c.aptosMessageOk(`APTOS\n${body}`, text.replace("join", "leave"), n), false);
});
