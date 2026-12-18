import assert from "node:assert/strict";
import { test } from "node:test";
import { assertMintWallet, bridgeErrorText, hasContractWalletCode, mintFailureState } from "../lib/cctpRecovery.ts";

test("EIP-7702 delegation remains an EOA; arbitrary contracts still warn", () => {
  assert.equal(hasContractWalletCode(undefined), false);
  assert.equal(hasContractWalletCode("0x"), false);
  assert.equal(hasContractWalletCode(`0xef0100${"12".repeat(20)}`), false);
  assert.equal(hasContractWalletCode("0xef0100"), true);
  assert.equal(hasContractWalletCode("0x6080604052"), true);
});
test("mint checks the exact mainnet, account and wallet connector after simulation", () => {
  const expected = { address: "0xAbC", connectorUid: "wallet-1" };
  const wallet = { address: "0xabc", chainId: 5042, connector: { uid: "wallet-1" } };
  assert.doesNotThrow(() => assertMintWallet(wallet, expected));
  assert.throws(() => assertMintWallet({ ...wallet, chainId: 5042002 }, expected), /Mainnet/);
  assert.throws(() => assertMintWallet({ ...wallet, address: "0xdef" }, expected), /wallet changed/);
  assert.throws(() => assertMintWallet({ ...wallet, connector: { uid: "wallet-2" } }, expected), /wallet changed/);
});
test("confirmation failures retain the submitted hash and pending state", () => {
  const hash = `0x${"12".repeat(32)}`;
  assert.deepEqual(mintFailureState(hash, "RPC unavailable"), { phase: "minting", arcTx: hash, reason: "Mint submitted; confirmation is not yet verified. Do not submit another mint. RPC unavailable" });
  assert.deepEqual(mintFailureState(undefined, "Rejected"), { phase: "attested", reason: "Rejected" });
});
test("nested provider errors explain recovery without encouraging another burn", () => {
  assert.match(bridgeErrorText({ cause: { code: 4200 } }), /named wallet connector/);
  assert.match(bridgeErrorText({ shortMessage: "HTTP request failed.", cause: { status: 503 } }), /Do not bridge again/);
  assert.match(bridgeErrorText({ cause: { code: 4001 } }), /cancelled/);
  const error = { message: "Known error" }; error.cause = error;
  assert.equal(bridgeErrorText(error), "Known error");
});
