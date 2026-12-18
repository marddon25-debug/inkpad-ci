import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPayment, cleanFields, kycFeeUsd, withinFee, feeAmount, kycReviewMessage, kycListMessage, listSignatureFresh, KYC_FEE_USD_DEFAULT } from "../lib/kycApply.ts";

const NOW = 1_800_000_000;
const CREATOR = "0x1111111111111111111111111111111111111111";
const FEE = "0x2222222222222222222222222222222222222222";
const USDC = "0x3333333333333333333333333333333333333333";
const rule = { creator: CREATOR, recipient: FEE, token: USDC, decimals: 6, unitUsd: 1, feeUsd: 299, nowSec: NOW };
const pay = (over = {}) => ({ sender: CREATOR, succeeded: true, time: NOW - 60, transfers: [{ token: USDC, from: CREATOR, to: FEE, value: 299_000_000n }], ...over });

test("fee: $299 by default, configurable, junk falls back", () => {
  assert.equal(KYC_FEE_USD_DEFAULT, 299);
  assert.equal(kycFeeUsd(undefined), 299);
  assert.equal(kycFeeUsd("499"), 499);
  assert.equal(kycFeeUsd("abc"), 299);
  assert.equal(kycFeeUsd("0"), 299);
  assert.equal(feeAmount(299, 2990), "0.100000");
  assert.equal(withinFee(290.1, 299), true);
  assert.equal(withinFee(289, 299), false);
  assert.equal(withinFee(320, 299), false, "overpayment is refused too");
});

test("payment: accepted when the creator paid the fee wallet the fee in the fee asset", () => {
  const r = checkPayment(pay(), rule);
  assert.equal(r.ok, true);
  assert.equal(r.usd, 299);
});

test("payment: every failure names itself", () => {
  const cases = [
    [pay({ succeeded: false }), /failed/],
    [pay({ sender: "0x4444444444444444444444444444444444444444" }), /creator/],
    [pay({ time: NOW - 80 * 3600 }), /too old/],
    [pay({ transfers: [{ token: USDC, from: CREATOR, to: "0x5555555555555555555555555555555555555555", value: 299_000_000n }] }), /nothing to the fee wallet/],
    [pay({ transfers: [{ token: "0x6666666666666666666666666666666666666666", from: CREATOR, to: FEE, value: 299_000_000n }] }), /nothing to the fee wallet/],
    [pay({ transfers: [{ token: USDC, from: CREATOR, to: FEE, value: 100_000_000n }] }), /worth about \$100/],
  ];
  for (const [p, re] of cases) {
    const r = checkPayment(p, rule);
    assert.equal(r.ok, false);
    assert.match(r.error, re);
  }
});

test("payment: native value and split transfers sum; Starknet felts compare canonically", () => {
  const native = checkPayment(
    { sender: CREATOR, succeeded: true, time: NOW, transfers: [{ token: "native", from: CREATOR, to: FEE.toUpperCase().replace("0X", "0x"), value: 10n ** 17n }] },
    { ...rule, token: "native", decimals: 18, unitUsd: 2990 },
  );
  assert.equal(native.ok, true);
  const split = checkPayment(pay({ transfers: [{ token: USDC, from: CREATOR, to: FEE, value: 150_000_000n }, { token: USDC, from: CREATOR, to: FEE, value: 149_000_000n }] }), rule);
  assert.equal(split.ok, true);
  const felt = (h) => "0x" + h.padStart(64, "0");
  const sn = checkPayment(
    { sender: felt("abc"), succeeded: true, time: NOW, transfers: [{ token: felt("4718f5a"), from: felt("abc"), to: "0xdef", value: 299n * 10n ** 18n / 1n }] },
    { creator: "0xABC", recipient: felt("def"), token: "0x4718f5a", decimals: 18, unitUsd: 1, feeUsd: 299, nowSec: NOW },
  );
  assert.equal(sn.ok, true);
});

test("form: cleaned, and bad fields refused", () => {
  const f = cleanFields({ projectName: "  Moon   Labs ", contact: "https://t.me/moonlabs_team", teamLinks: ["https://x.com/a", "https://x.com/a", "https://github.com/b"], docsLink: "https://drive.google.com/x" });
  assert.equal(f.projectName, "Moon Labs");
  assert.equal(f.contact, "@moonlabs_team");
  assert.deepEqual(f.teamLinks, ["https://x.com/a", "https://github.com/b"]);
  assert.throws(() => cleanFields({ ...f, contact: "call me" }), /Contact/);
  assert.throws(() => cleanFields({ ...f, docsLink: "javascript:alert(1)" }), /Documents/);
  assert.throws(() => cleanFields({ ...f, teamLinks: ["http://x.com/a"] }), /https/);
  assert.throws(() => cleanFields({ ...f, teamLinks: [] }), /Team/);
  assert.equal(cleanFields({ ...f, contact: "ops@moonlabs.io" }).contact, "ops@moonlabs.io");
});

test("owner messages bind the decision and the reason; listing signatures expire", () => {
  assert.notEqual(kycReviewMessage("id1", "approved", ""), kycReviewMessage("id1", "rejected", ""));
  assert.notEqual(kycReviewMessage("id1", "rejected", "a"), kycReviewMessage("id1", "rejected", "b"));
  assert.notEqual(kycReviewMessage("id1", "approved", ""), kycReviewMessage("id2", "approved", ""));
  assert.match(kycListMessage(NOW), /issued: 1800000000/);
  assert.equal(listSignatureFresh(NOW - 60, NOW), true);
  assert.equal(listSignatureFresh(NOW - 3600, NOW), false);
  assert.equal(listSignatureFresh(NOW + 3600, NOW), false);
});
