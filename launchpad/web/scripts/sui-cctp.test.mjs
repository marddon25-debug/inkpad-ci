import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SUI_CCTP, SUI_CCTP_DOMAIN, SUI_MINTS_PER_TX, buildSuiBurnTx, buildSuiMintTx, cctpMessageTarget, suiCctpRecipient, suiOutSplit } from "../lib/sui/cctp.ts";

const SENDER = "0xc6e6e743299484ea72efbb6522b0da33ece0b121c4ee3725d5415a7388ff9dfc";
const calls = (tx) => tx.getData().commands.filter((c) => c.MoveCall).map((c) => `${c.MoveCall.module}::${c.MoveCall.function}`);

test("recipients: EVM padded to 32 bytes, Sui kept, junk refused", () => {
  assert.equal(suiCctpRecipient("0x4939C8375560a44366340d508495d0848c0bDAC1"), "0x0000000000000000000000004939c8375560a44366340d508495d0848c0bdac1");
  assert.equal(suiCctpRecipient(SENDER), SENDER);
  assert.throws(() => suiCctpRecipient("0x1234"));
  assert.throws(() => suiCctpRecipient("alice.sui"));
});

test("Sui-out split: platform fee, forward budget +10%, fractional fast-fee bps, too-small refused", () => {
  const s = suiOutSplit(10_000_000n, 100, 17_287n, 1.3);
  assert.equal(s.fee, 100_000n);
  assert.equal(s.burn, 9_900_000n);
  assert.equal(s.maxFee, 17_287n + 1_729n + 1_287n);
  assert.equal(s.receivesAtLeast, s.burn - s.maxFee);
  assert.equal(suiOutSplit(10_000_000n, 0, 17_287n).fee, 0n);
  assert.throws(() => suiOutSplit(19_000n, 0, 17_287n), /Too small/);
});

test("burn PTB: fee transfer + per-leg deposit_for_burn → handler::burn → complete_burn, Forwarding hook", () => {
  const tx = buildSuiBurnTx({ sender: SENDER, legs: [{ burn: 1_000_000n, maxFee: 20_000n, recipient: "0x4939c8375560a44366340d508495d0848c0bdac1" }, { burn: 2_000_000n, maxFee: 20_000n, recipient: "0x000000000000000000000000000000000000dEaD" }], fee: 30_000n, feeRecipient: SENDER, destDomain: 26, finality: 1000, forward: true });
  assert.deepEqual(calls(tx), ["deposit_for_burn::deposit_for_burn", "handler::burn", "deposit_for_burn::complete_burn", "deposit_for_burn::deposit_for_burn", "handler::burn", "deposit_for_burn::complete_burn"]);
  const d = tx.getData();
  assert.equal(d.commands.filter((c) => c.TransferObjects).length, 1);
  const shared = d.inputs.filter((i) => i.Object?.SharedObject).map((i) => i.Object.SharedObject.objectId);
  assert.ok(shared.includes(SUI_CCTP.treasury.objectId) && shared.includes(SUI_CCTP.tmmState.objectId));
  assert.throws(() => buildSuiBurnTx({ sender: SENDER, legs: [], fee: 0n, feeRecipient: null, destDomain: 26, finality: 1000, forward: true }));
  assert.throws(() => buildSuiBurnTx({ sender: SENDER, legs: [{ burn: 1n, maxFee: 0n, recipient: SENDER }], fee: 1n, feeRecipient: null, destDomain: 26, finality: 1000, forward: true }), /fee wallet/);
  assert.throws(() => buildSuiBurnTx({ sender: SENDER, legs: [{ burn: 1n, maxFee: 0n, recipient: SENDER }], fee: 0n, feeRecipient: null, destDomain: SUI_CCTP_DOMAIN, finality: 1000, forward: false }), /not a bridge/);
});

// a real Base → Sui V2 message (minted on Sui mainnet in 6v4b2GTq…)
const MSG = "0x0000000100000007000000083974bf29540ca99d715ec5f322263c1e50d96208b5d3de2a2c7d7d015da6b39d00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5df47842a2b5ac4483731927a7500175a9354d2eccd94312aa591ec50b9e8657e60000000000000000000000000000000000000000000000000000000000000000000007d0000007d0000000010000000000000000000000003c499c542cef5e3811e1192ce70d8cc03d5c335932ef44a91012bc781c14df74c006155394f3a3c53b3c9b809298aa332c54e11300000000000000000000000000000000000000000000000000000002540be400000000000000000000000000c0db69288c2b18437a107cbf702e5395d42c4a82000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

test("message target: destination domain + mint recipient read from a V2 burn message", () => {
  assert.deepEqual(cctpMessageTarget(MSG), { destDomain: 8, recipient: "0x32ef44a91012bc781c14df74c006155394f3a3c53b3c9b809298aa332c54e113" });
  assert.throws(() => cctpMessageTarget("0x00"));
});

test("mint PTB: receive_message → prepare_mint → handler::mint → complete_mint per message, ≤50 per tx", () => {
  const tx = buildSuiMintTx(SENDER, [{ message: MSG, attestation: "0xabcd" }, { message: MSG, attestation: "0xabcd" }]);
  assert.deepEqual(calls(tx), Array(2).fill(["receive_message::receive_message", "handle_receive_message::prepare_mint", "handler::mint", "handle_receive_message::complete_mint"]).flat());
  assert.throws(() => buildSuiMintTx(SENDER, []));
  assert.throws(() => buildSuiMintTx(SENDER, Array(SUI_MINTS_PER_TX + 1).fill({ message: MSG, attestation: "0xab" })));
  assert.throws(() => buildSuiMintTx(SENDER, [{ message: "nothex", attestation: "0xab" }]), /bad attestation/);
});

test("client: keys never leave the tab, mints check Circle's message against the transfer", () => {
  const src = readFileSync(new URL("../lib/client/suiCctpBridge.ts", import.meta.url), "utf8");
  assert.ok(!/fetch\([^)]*(secret|privateKey)/i.test(src));
  assert.match(src, /tgt\.destDomain === SUI_CCTP_DOMAIN && tgt\.recipient === suiCctpRecipient\(pairs\[b\.i\]\.to\)/);
  assert.match(src, /kp\.toSuiAddress\(\) !== from/);
});
