// Starknet referrals, the pure rules (lib/starknet/referral.ts): codes, the 20% share, and the signed messages are
// stable and bind exactly what they say (the ledger itself was run end to end on mainnet receipts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const R = await import("../lib/starknet/referral.ts");

const SN = "0x150113cc96960219410032dbf24e7fdb7f522818541a03f5c62178a292c44f0";
const EVM = "0x8Ec9187B1fd4ac1e807bBd04F9044c1130daf211";

test("referral codes: EVM lowercased, Starknet felts padded, anything else refused", () => {
  assert.equal(R.refKey(EVM), EVM.toLowerCase());
  assert.equal(R.refKey(SN), "0x0" + SN.slice(2));
  assert.equal(R.refKey("0x12"), "");
  assert.equal(R.refKey("hello"), "");
  assert.ok(R.isEvmRef(R.refKey(EVM)) && !R.isEvmRef(R.refKey(SN)));
});

test("the referrer's share is 20% of the fee, floored, never negative", () => {
  assert.equal(R.referralShare(1_500_000_000_000_000n), 300_000_000_000_000n);
  assert.equal(R.referralShare(4n), 0n);
  assert.equal(R.referralShare(-5n), 0n);
});

test("signed messages bind the referrer, the payout account and the time", () => {
  const m = R.snPayoutMessage(EVM, SN, 1_700_000_000_000);
  assert.match(m, /referrer: 0x8ec9187b/);
  assert.match(m, new RegExp(`pay to \\(Starknet\\): 0x0${SN.slice(2)}`));
  assert.notEqual(m, R.snPayoutMessage(EVM, SN, 1_700_000_000_001));
  const t = R.snReferralBindTypedData(SN, EVM);
  assert.equal(t.message.referrer, EVM.toLowerCase());
  assert.equal(t.domain.chainId, "SN_MAIN");
  assert.notDeepEqual(t.message, R.snReferralBindTypedData(SN, SN).message);
});
