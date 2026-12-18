// Sui <-> EVM multi-wallet bridge (lib/sui/bridge.ts + the planner in lib/client/suiMultiBridge.ts):
// key parsing, pair planning with Sui addresses, and the route checks that must REFUSE a wrong
// sender / a too-large spend / a wrong EVM target. Offline + pure.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { Ed25519Keypair } = await import("@mysten/sui/keypairs/ed25519");
const { Transaction } = await import("@mysten/sui/transactions");
const { decodeSuiPrivateKey: DECODE } = await import("@mysten/sui/cryptography");
const B = await import("../lib/sui/bridge.ts");
const { planPairs } = await import("../lib/client/multiBridge.ts");

const kp = Ed25519Keypair.generate();
const seed = kp.getSecretKey(); // suiprivkey1...
const ME = kp.toSuiAddress();
const OTHER = Ed25519Keypair.generate().toSuiAddress();
const EVM = "0x1111111111111111111111111111111111111111";

test("Sui keys: suiprivkey1, 0x 32-byte and base64 parse to the same address; junk is refused", () => {
  const raw = B.suiKeypairOf(seed);
  assert.equal(raw.toSuiAddress(), ME);
  const { secretKey } = DECODE(seed);
  const hex = "0x" + Buffer.from(secretKey).toString("hex");
  const b64 = Buffer.from(secretKey).toString("base64");
  const r = B.parseSuiKeys([seed, `${hex},1.5`, b64, "nope", "0x12"].join("\n"));
  assert.deepEqual(r.wallets.map((w) => w.address), [ME, ME, ME]);
  assert.equal(r.wallets[1].amount, "1.5");
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /not a Sui private key/);
});

test("dests: full Sui addresses only on the Sui side, 0x40 on the EVM side", () => {
  const s = B.parseBridgeDests(`${OTHER},2\n0x2\n${EVM}`, "sui");
  assert.deepEqual(s.dests, [{ address: OTHER, amount: "2" }]);
  assert.equal(s.errors.length, 2);
  const e = B.parseBridgeDests(`${EVM}\n${OTHER}`, "evm");
  assert.equal(e.dests.length, 1);
});

test("planning with Sui senders and destinations (one->many, many->one, many->many)", () => {
  const src = [{ vm: "sui", address: ME, secret: seed }, { vm: "sui", address: OTHER, secret: "x", amount: "3" }];
  const one = planPairs("one2many", { sources: [], connected: ME, dests: [{ address: OTHER }, { address: ME, amount: "0.5" }], each: "1", decimals: 9 });
  assert.deepEqual(one.pairs.map((p) => p.amount), [1_000_000_000n, 500_000_000n]);
  const m1 = planPairs("many2one", { sources: src, connected: null, dests: [{ address: EVM }], each: "1", decimals: 6 });
  assert.deepEqual(m1.pairs.map((p) => [p.from, p.to, p.amount]), [[ME, EVM, 1_000_000n], [OTHER, EVM, 3_000_000n]]);
  const mm = planPairs("many2many", { sources: src, connected: null, dests: [{ address: EVM }], each: "1", decimals: 6 });
  assert.match(mm.error, /2 senders but 1 addresses/);
});

async function suiTx(sender, { budget = 2_000_000n, giveGas = false, recipient = EVM } = {}) {
  const tx = new Transaction();
  tx.setSender(sender);
  tx.setGasBudget(budget);
  tx.setGasPrice(1000);
  tx.setGasPayment([{ objectId: "0x" + "a".repeat(64), version: "1", digest: "11111111111111111111111111111111" }]);
  const [c] = tx.splitCoins(tx.gas, [10_000_000_000n]);
  tx.moveCall({ target: "0x2::coin::destroy_zero", typeArguments: ["0x2::sui::SUI"], arguments: [c, tx.pure.string(recipient)] });
  if (giveGas) tx.transferObjects([tx.gas], OTHER);
  return Buffer.from(await tx.build()).toString("base64");
}

test("Sui tx static check: right sender passes; wrong sender, giant budget, gas-coin transfer, missing recipient refused", async () => {
  const ok = B.checkSuiTxStatic(await suiTx(ME), { from: ME, evmRecipient: EVM });
  assert.equal(ok.ok, true);
  assert.equal(ok.gasBudget, 2_000_000n);
  assert.match(B.checkSuiTxStatic(await suiTx(OTHER), { from: ME, evmRecipient: EVM }).reason, /another sender/);
  assert.match(B.checkSuiTxStatic(await suiTx(ME, { budget: 900_000_000n }), { from: ME, evmRecipient: EVM }).reason, /gas budget/);
  assert.match(B.checkSuiTxStatic(await suiTx(ME, { giveGas: true }), { from: ME, evmRecipient: EVM }).reason, /whole gas coin/);
  assert.match(B.checkSuiTxStatic(await suiTx(ME, { recipient: "0x2222222222222222222222222222222222222222" }), { from: ME, evmRecipient: EVM }).reason, /EVM recipient/);
  assert.match(B.checkSuiTxStatic("not-a-tx", { from: ME, evmRecipient: EVM }).reason, /unreadable/);
});

test("Sui spend check (simulated balance changes): within amount+gas passes; too large or another coin refused", () => {
  const p = { from: ME, coinType: B.SUI_TYPE, amount: 10_000_000_000n, gasBudget: 2_000_000n };
  const sui = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";
  assert.equal(B.checkSuiSpend([{ coinType: sui, address: ME, amount: "-10001500000" }], p).ok, true);
  assert.match(B.checkSuiSpend([{ coinType: sui, address: ME, amount: "-10100000000" }], p).reason, /spends/);
  assert.match(B.checkSuiSpend([{ coinType: B.SUI_USDC_TYPE, address: ME, amount: "-1" }], p).reason, /another coin/);
  // someone else's balance change is not the sender's spend
  assert.equal(B.checkSuiSpend([{ coinType: sui, address: OTHER, amount: "-99999999999999" }], p).ok, true);
  // a USDC route: USDC up to the amount, SUI only up to gas
  const u = { from: ME, coinType: B.SUI_USDC_TYPE, amount: 20_000_000n, gasBudget: 2_000_000n };
  assert.equal(B.checkSuiSpend([{ coinType: B.SUI_USDC_TYPE, address: ME, amount: "-20000000" }, { coinType: sui, address: ME, amount: "-1500000" }], u).ok, true);
  assert.match(B.checkSuiSpend([{ coinType: B.SUI_USDC_TYPE, address: ME, amount: "-20000001" }], u).reason, /spends/);
  assert.match(B.checkSuiSpend([{ coinType: sui, address: ME, amount: "-50000000" }], u).reason, /beyond its gas/);
});

test("EVM tx check: LI.FI diamond, exact value, Sui recipient in calldata", () => {
  const diamond = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
  const data = "0xdeadbeef" + OTHER.slice(2);
  const base = { tx: { to: diamond, data, value: "0", chainId: 8453 }, approvalAddress: diamond, chainId: 8453, native: false, amount: 20_000_000n, from: EVM, suiRecipient: OTHER };
  assert.equal(B.checkEvmLifiTx(base).ok, true);
  assert.match(B.checkEvmLifiTx({ ...base, tx: { ...base.tx, to: EVM } }).reason, /not the LI.FI diamond/);
  assert.match(B.checkEvmLifiTx({ ...base, approvalAddress: EVM }).reason, /spender/);
  assert.match(B.checkEvmLifiTx({ ...base, tx: { ...base.tx, value: "1" } }).reason, /value/);
  assert.match(B.checkEvmLifiTx({ ...base, native: true }).reason, /value/);
  assert.equal(B.checkEvmLifiTx({ ...base, native: true, tx: { ...base.tx, value: "20000000" } }).ok, true);
  assert.match(B.checkEvmLifiTx({ ...base, tx: { ...base.tx, chainId: 1 } }).reason, /another chain/);
  assert.match(B.checkEvmLifiTx({ ...base, suiRecipient: ME }).reason, /Sui recipient/);
});

test("asset allowlist: Sui SUI/USDC + EVM majors LI.FI routes; no Arc", () => {
  assert.deepEqual(B.SUI_ASSETS.map((a) => a.symbol), ["SUI", "USDC"]);
  assert.ok(B.EVM_ASSETS.length >= 6);
  assert.ok(!B.EVM_ASSETS.some((a) => a.chainId === 5042));
  assert.equal(B.findAsset("8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913")?.symbol, "USDC");
  assert.ok(B.isTxHash("CEF5Fk9qGyprfs7ewhMPLtqKrbwENktKuPtSJKwzDQcb"));
});
