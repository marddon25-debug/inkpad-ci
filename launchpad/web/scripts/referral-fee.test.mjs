// Referral credit for stocks / Uni stocks / OTC / one-tx bundles (lib/referralFee.ts): only what a
// transaction actually paid our fee wallets counts, and the referrer gets 20% of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";

registerHooks({ resolve(s, c, n) { return s === "./bridge/fee" && c.parentURL?.includes("/lib/") ? n("./bridge/fee.ts", c) : n(s, c); } });
const F = await import("../lib/referralFee.ts");

const ABI = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Fee(address token, uint256 totalAmount, uint256 totalFee, address[] recipients, uint256[] amounts, bool isBps)",
]);
const FEE = "0xa6274c9b22c127143b201294eddc51c344444444";
const USDC = "0x3600000000000000000000000000000000000000";
const OTHER = "0x" + "9".repeat(40);
const transfer = (token, to, value) => ({
  address: token,
  topics: encodeEventTopics({ abi: ABI, eventName: "Transfer", args: { from: OTHER, to } }),
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});
const kyberFee = (token, recipients, amounts) => ({
  address: "0x6131b5fae19ea4f9d964eac0408e4408b66337b5",
  topics: encodeEventTopics({ abi: ABI, eventName: "Fee" }),
  data: encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "uint256[]" }, { type: "bool" }],
    [token, 1000n, 40n, recipients, amounts, true]),
});

test("only transfers to a platform fee wallet count, summed per token", () => {
  const got = F.feesPaid([transfer(USDC, FEE, 300_000n), transfer(USDC, OTHER, 9_999_999n), transfer(USDC, FEE, 100_000n)], new Set([FEE]));
  assert.deepEqual(got, [{ token: USDC, amount: 400_000n }]);
});

test("a native-coin fee is read from KyberSwap's Fee event; an ERC-20 one is not double-counted", () => {
  const native = F.feesPaid([kyberFee(F.NATIVE, [FEE, OTHER], [7n, 5n])], new Set([FEE]));
  assert.deepEqual(native, [{ token: F.NATIVE, amount: 7n }]);
  const erc = F.feesPaid([kyberFee(USDC, [FEE], [40n]), transfer(USDC, FEE, 40n)], new Set([FEE]));
  assert.deepEqual(erc, [{ token: USDC, amount: 40n }]);
});

test("no fee to us, junk logs: nothing; the share is exactly 20%", () => {
  assert.deepEqual(F.feesPaid([transfer(USDC, OTHER, 5n), { address: USDC, topics: ["0x01"], data: "0x" }], new Set([FEE])), []);
  assert.equal(F.referralShareUsd(1.5), 0.3);
  assert.equal(F.referralShareUsd(0), 0);
  assert.equal(F.referralShareUsd(NaN), 0);
});

test("one-tx bundle: the attestation names wallet, owner and tx, and only the wallet's key verifies it", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { verifyMessage } = await import("viem");
  const w = privateKeyToAccount("0x" + "11".repeat(32));
  const other = privateKeyToAccount("0x" + "22".repeat(32));
  const owner = "0x" + "AB".repeat(20);
  const hash = "0x" + "cd".repeat(32);
  const msg = F.bundleAttestMessage(w.address, owner, hash);
  assert.ok(msg.includes(w.address.toLowerCase()) && msg.includes(owner.toLowerCase()) && msg.includes(hash));
  assert.equal(await verifyMessage({ address: w.address, message: msg, signature: await w.signMessage({ message: msg }) }), true);
  assert.equal(await verifyMessage({ address: w.address, message: msg, signature: await other.signMessage({ message: msg }) }), false);
  // a signature for one tx does not carry to another
  const msg2 = F.bundleAttestMessage(w.address, owner, "0x" + "ce".repeat(32));
  assert.equal(await verifyMessage({ address: w.address, message: msg2, signature: await w.signMessage({ message: msg }) }), false);
});

test("the one-tx engines report each landed chunk, and the server checks the sender against the signing wallet", async () => {
  const { readFileSync } = await import("node:fs");
  const eng = readFileSync(new URL("../lib/client/arcWalletBundle.ts", import.meta.url), "utf8");
  assert.equal((eng.match(/p\.onLanded\?\.\(hash, legs\[sub\]\)/g) ?? []).length, 2, "oneTxBulk and oneTxSwapBulk both report");
  assert.match(eng, /oneTxBulk\(one\$,/);
  assert.match(eng, /runExternalBulk\(one\$,/);
  const api = readFileSync(new URL("../app/api/referral/route.ts", import.meta.url), "utf8");
  assert.match(api, /const sender = wallet \|\| trader;/);
  assert.match(api, /rc\.from\.toLowerCase\(\) !== sender\.toLowerCase\(\)/);
});
