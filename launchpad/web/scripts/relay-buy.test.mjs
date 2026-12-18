// "Pay from any chain" (Relay): the destination calls we ask Relay to run, and the checks that
// stand between Relay's answer and the user's wallet. Offline: no network, no wallet, no key.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
import { decodeFunctionData, encodeAbiParameters, getAddress } from "viem";
// lib/relayBuy.ts imports ./appFee (extensionless): the shared resolver hook loads it.
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const {
  RELAY_BUY_ABI, RELAY_ORIGINS, NATIVE_EVM, RELAY_SOLANA, SOL_NATIVE, COMPUTE_BUDGET,
  checkDestinationCalls, checkSolanaDeposit, decodeRelayCall, encodeBuyTxs, findOrigin, minOutFor, originKey, GAS_TOPUP, relayAppFee,
} = await import("../lib/relayBuy.ts");
const { APP_SWAP_FEE_BPS, appFeeOf } = await import("../lib/appFee.ts");

const USER = getAddress("0x8ba1f109551bD432803012645Ac136ddd64DBA72");
const TOKEN = getAddress("0xe9798F2d76456738784143123EE4aA4fF3e23d9e");
const WBNB = getAddress("0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c");
const ARC_USDC = getAddress("0x3600000000000000000000000000000000000000");
const ROUTER = getAddress("0x4727213D5280B57E3eAE6D1eFF981737A7d695f9");
const BUNDLER = getAddress("0x2a4D0AA92e7Bc3226FD5AaaC5D369097256677EE");
const V2 = getAddress("0x10ED43C718714eb63d5aA57B78B54704E256024E");
const dl = 1_900_000_000n;
const plan = (o) => ({ venue: "router", token: TOKEN, quote: WBNB, quoteIsWrappedNative: true, target: ROUTER, amountIn: 10n ** 16n, minOut: 12345n, recipient: USER, deadline: dl, ...o });
const dec = (data) => decodeFunctionData({ abi: RELAY_BUY_ABI, data });

test("curve buy: ONE payable bundler call, the user as the only recipient, a real floor, no bundle fee", () => {
  const { txs, destCurrency, amount } = encodeBuyTxs(plan({ venue: "curve", target: BUNDLER }));
  assert.equal(destCurrency, NATIVE_EVM);
  assert.equal(amount, 10n ** 16n);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].to, BUNDLER);
  assert.equal(txs[0].value, String(10n ** 16n));
  const d = dec(txs[0].data);
  assert.equal(d.functionName, "bundleBuyCurveMin");
  const [token, recipients, amounts, mins, feeBps] = d.args;
  assert.equal(token, TOKEN);
  assert.deepEqual(recipients, [USER]);
  assert.deepEqual(amounts, [10n ** 16n]);
  assert.deepEqual(mins, [12345n]);
  assert.equal(feeBps, 0, "the pad's own fee is on-chain; the relay path adds none");
  assert.throws(() => encodeBuyTxs(plan({ venue: "curve", target: BUNDLER, quoteIsWrappedNative: false })), /native/);
});

test("router buy on a wrapped-native quote: wrap, approve exactly, buy to the user", () => {
  const { txs, destCurrency } = encodeBuyTxs(plan({}));
  assert.equal(destCurrency, NATIVE_EVM);
  assert.deepEqual(txs.map((t) => dec(t.data).functionName), ["deposit", "approve", "buy"]);
  assert.equal(txs[0].to, WBNB); assert.equal(txs[0].value, String(10n ** 16n));
  assert.deepEqual(dec(txs[1].data).args, [ROUTER, 10n ** 16n]);
  const [token, baseIn, min, to] = dec(txs[2].data).args;
  assert.equal(token, TOKEN); assert.equal(baseIn, 10n ** 16n); assert.equal(min, 12345n); assert.equal(to, USER);
  assert.equal(txs[1].value, "0"); assert.equal(txs[2].value, "0");
});

test("router buy on an ERC-20 quote (Arc USDC): Relay delivers the token itself, approve + buy", () => {
  const { txs, destCurrency, amount } = encodeBuyTxs(plan({ quote: ARC_USDC, quoteIsWrappedNative: false, amountIn: 1_000_000n }));
  assert.equal(destCurrency, ARC_USDC.toLowerCase());
  assert.equal(amount, 1_000_000n);
  assert.deepEqual(txs.map((t) => dec(t.data).functionName), ["approve", "buy"]);
  assert.ok(txs.every((t) => t.value === "0"));
});

test("graduated v2 pair: the fee-on-transfer-safe swap, path quote -> token, to the user", () => {
  const { txs } = encodeBuyTxs(plan({ venue: "pair", target: V2 }));
  const d = dec(txs.at(-1).data);
  assert.equal(d.functionName, "swapExactTokensForTokensSupportingFeeOnTransferTokens");
  assert.deepEqual(d.args[2], [WBNB, TOKEN]);
  assert.equal(d.args[3], USER);
});

// ── The app's 0.3% (lib/appFee.ts), paid inside the same Relay fill ─────────────────────────
const FEE_TO = getAddress("0xa6274c9b22C127143B201294EDdc51C344444444");

test("app fee: a router buy wraps the whole input, sends 0.3% to the fee wallet, and trades the rest", () => {
  const amountIn = 10n ** 16n;
  const fee = appFeeOf(amountIn, APP_SWAP_FEE_BPS);
  assert.equal(APP_SWAP_FEE_BPS, 30);
  assert.equal(fee, 30_000_000_000_000n);
  const p = plan({ feeTo: FEE_TO });
  assert.equal(relayAppFee(p), fee);
  const { txs, amount } = encodeBuyTxs(p);
  assert.equal(amount, amountIn, "Relay still delivers the gross input: the fee comes out of it on the destination");
  assert.deepEqual(txs.map((t) => dec(t.data).functionName), ["deposit", "transfer", "approve", "buy"]);
  assert.equal(txs[0].value, String(amountIn));
  assert.equal(txs[1].to, WBNB);
  assert.deepEqual(dec(txs[1].data).args, [FEE_TO, fee]);
  assert.deepEqual(dec(txs[2].data).args, [ROUTER, amountIn - fee], "the venue is approved for the net only");
  const [, baseIn, min, to] = dec(txs[3].data).args;
  assert.equal(baseIn, amountIn - fee);
  assert.equal(min, 12345n, "the floor is the browser's, priced on the same net amount: untouched");
  assert.equal(to, USER);
});

test("app fee: an ERC-20 quote (Arc USDC) and a v2 pair pay it the same way, no wrap", () => {
  const { txs } = encodeBuyTxs(plan({ quote: ARC_USDC, quoteIsWrappedNative: false, amountIn: 1_000_000n, feeTo: FEE_TO }));
  assert.deepEqual(txs.map((t) => dec(t.data).functionName), ["transfer", "approve", "buy"]);
  assert.deepEqual(dec(txs[0].data).args, [FEE_TO, 3_000n]);
  assert.equal(dec(txs[2].data).args[1], 997_000n);
  const pair = encodeBuyTxs(plan({ venue: "pair", target: V2, feeTo: FEE_TO }));
  const sw = dec(pair.txs.at(-1).data);
  assert.equal(sw.args[0], 10n ** 16n - 30_000_000_000_000n);
});

test("app fee: none on the bonding curve (the pad takes its fee in-contract), none without a fee wallet, none on dust", () => {
  const curve = plan({ venue: "curve", target: BUNDLER, feeTo: FEE_TO });
  assert.equal(relayAppFee(curve), 0n);
  assert.equal(dec(encodeBuyTxs(curve).txs[0].data).args[4], 0, "curve bundler call keeps feeBps 0");
  assert.equal(relayAppFee(plan({ feeTo: null })), 0n);
  const dust = encodeBuyTxs(plan({ amountIn: 333n, feeTo: FEE_TO }));
  assert.ok(!dust.txs.some((t) => dec(t.data).functionName === "transfer"), "a fee that rounds to 0 adds no transfer");
  assert.equal(dec(dust.txs.at(-1).data).args[1], 333n);
});

test("no floor, no buy: a zero minimum-out or amount is refused", () => {
  assert.throws(() => encodeBuyTxs(plan({ minOut: 0n })), /minimum-out/);
  assert.throws(() => encodeBuyTxs(plan({ amountIn: 0n })), /positive/);
  assert.equal(minOutFor(10000n, 200), 9800n);
  assert.equal(minOutFor(10000n, 0), 9999n, "0 slippage is clamped to 1 bp, never minOut == quote");
});

// Relay's measured layout: to | 0x60 | value | 0x20 | len | data (see decodeRelayCall).
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const relayCall = (t) => {
  const d = t.data.slice(2);
  return "0x" + word(t.to) + word(0x60) + word(t.value) + word(0x20) + word(d.length / 2) + d.padEnd(Math.ceil(d.length / 64) * 64, "0");
};
const abiCall = (t) => encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "uint256" }], [t.to, t.data, BigInt(t.value)]);

test("Relay's call encoding decodes to the exact call (fixture from a live BNB quote, 2026-10-16)", () => {
  const live = "0x000000000000000000000000bb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000071afd498d000000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000004d0e30db000000000000000000000000000000000000000000000000000000000";
  assert.deepEqual(decodeRelayCall(live), { to: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", data: "0xd0e30db0", value: 2_000_000_000_000_000n });
  const { txs } = encodeBuyTxs(plan({}));
  checkDestinationCalls({ calls: txs.map(abiCall) }, txs); // the plain ABI layout too
  assert.throws(() => decodeRelayCall("0x1234"), /encoding/);
});

test("Relay's order must run exactly our calls (target, calldata, value, order)", () => {
  const { txs } = encodeBuyTxs(plan({}));
  checkDestinationCalls({ calls: txs.map(relayCall) }, txs);
  // A different recipient in the buy
  const evil = encodeBuyTxs(plan({ recipient: getAddress("0x000000000000000000000000000000000000dEaD") })).txs;
  assert.throws(() => checkDestinationCalls({ calls: evil.map(relayCall) }, txs), /destination call 3/);
  // Reordered, missing, extra, absent, garbage
  assert.throws(() => checkDestinationCalls({ calls: [...txs].reverse().map(relayCall) }, txs), /didn't check out/);
  assert.throws(() => checkDestinationCalls({ calls: txs.slice(1).map(relayCall) }, txs), /destination calls/);
  assert.throws(() => checkDestinationCalls({ calls: [...txs, txs[0]].map(relayCall) }, txs), /destination calls/);
  assert.throws(() => checkDestinationCalls(undefined, txs), /destination calls/);
  assert.throws(() => checkDestinationCalls({ calls: ["0x1234", "0x", "0x"] }, txs), /encoding/);
  // Same call, more value
  assert.throws(() => checkDestinationCalls({ calls: txs.map((t, i) => relayCall(i === 0 ? { ...t, value: "1" } : t)) }, txs), /destination call 1/);
});

const DEPOSITORY = "99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2";
const VAULT = "7uTT8Xi5RWXzy7h9XL244GRgEycDYDhLjr3ZyNdXi8pZ";
const SOL_USER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const le64 = (v) => { let h = ""; for (let i = 0; i < 8; i++) { h += Number(v & 0xffn).toString(16).padStart(2, "0"); v >>= 8n; } return h; };
// Shape measured from a live Relay quote (Solana SOL -> Arc buy, 2026-10-16).
const depositIx = (amount, o = {}) => ({
  programId: DEPOSITORY,
  keys: [
    { pubkey: "Dodg2HifwU8rmaVVyMyUZDGTRbqAJTyVYxXPwcbNpBKc", isSigner: false, isWritable: false },
    { pubkey: SOL_USER, isSigner: true, isWritable: true },
    { pubkey: SOL_USER, isSigner: false, isWritable: false },
    { pubkey: VAULT, isSigner: false, isWritable: true },
    { pubkey: "11111111111111111111111111111111", isSigner: false, isWritable: false },
  ],
  data: "0d9e0ddf5fd51c06" + le64(amount) + "b406794d3650d5749e7bc25fd0cb1b139917be4f3ccd3b74becb798889ddd91e",
  ...o,
});

test("a Solana origin pays Relay's depository exactly the quoted lamports, signed by the user only", () => {
  const w = { user: SOL_USER, depository: DEPOSITORY, vault: VAULT, amount: 9_943_891n };
  checkSolanaDeposit([depositIx(9_943_891n)], w);
  checkSolanaDeposit([{ programId: COMPUTE_BUDGET, keys: [], data: "02" }, depositIx(9_943_891n)], w);
  assert.throws(() => checkSolanaDeposit([depositIx(9_943_892n)], w), /deposit amount/);
  assert.throws(() => checkSolanaDeposit([depositIx(9_943_891n), { programId: "11111111111111111111111111111111", keys: [{ pubkey: SOL_USER, isSigner: true, isWritable: true }], data: "02000000" }], w), /program/);
  assert.throws(() => checkSolanaDeposit([depositIx(9_943_891n, { keys: [...depositIx(1n).keys, { pubkey: "Hm9fUgcn7qwDaiNTFiGh6pNtVATgnaRcmK6Bbx6EMZfP", isSigner: true, isWritable: true }] })], w), /signer/);
  assert.throws(() => checkSolanaDeposit([depositIx(9_943_891n), depositIx(9_943_891n)], w), /deposit count/);
  assert.throws(() => checkSolanaDeposit([], w), /no instructions/);
  assert.throws(() => checkSolanaDeposit([depositIx(9_943_891n, { programId: "Evil111111111111111111111111111111111111111" })], w), /program/);
});

test("origins are a curated list: native or a named token, no duplicates, Solana by Relay's id", () => {
  const keys = new Set();
  for (const o of RELAY_ORIGINS) {
    const k = originKey(o);
    assert.ok(!keys.has(k), k); keys.add(k);
    if (o.vm === "evm") assert.ok(o.currency === NATIVE_EVM || /^0x[0-9a-f]{40}$/.test(o.currency), k);
    else { assert.equal(o.chainId, RELAY_SOLANA); assert.ok(o.currency === SOL_NATIVE || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(o.currency)); }
  }
  assert.equal(findOrigin(8453, "0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913")?.symbol, "USDC", "matched case-insensitively");
  assert.equal(findOrigin(8453, "0x0000000000000000000000000000000000000001"), undefined, "an unknown token is never an origin");
  for (const id of [5042, 4663, 56, 8453, 143, 324]) assert.ok(GAS_TOPUP[id] > 0n, `gas top-up for ${id}`);
});

test("source guards: the server checks every route and the client never holds a key", () => {
  const server = fs.readFileSync(new URL("../lib/server/relay.ts", import.meta.url), "utf8");
  const client = fs.readFileSync(new URL("../lib/client/relay.ts", import.meta.url), "utf8");
  const route = fs.readFileSync(new URL("../app/api/relay/route.ts", import.meta.url), "utf8");
  assert.match(server, /^import "server-only";/);
  for (const f of ["checkDestinationCalls(", "checkRelaySteps(", "checkSolanaDeposit(", "relayContracts(", "encodeBuyTxs("]) assert.ok(server.includes(f), f);
  // The destination plan comes from the chain, never from browser calldata.
  assert.doesNotMatch(server, /b\.txs|b\.data|body\.txs/);
  assert.match(route, /rateLimit\(/);
  for (const src of [server, client, route]) {
    const code = src.replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /privateKey|secretKey|mnemonic|seedPhrase|fromSecretKey|privateKeyToAccount|walletClient/i);
  }
  // Re-quote before signing, refusing a price that moved past what was shown.
  const box = fs.readFileSync(new URL("../components/relay/RelayBuy.tsx", import.meta.url), "utf8");
  assert.match(box, /maxIn/);
});
