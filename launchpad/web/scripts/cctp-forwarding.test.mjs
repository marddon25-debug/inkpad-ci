import assert from "node:assert/strict";
import { test } from "node:test";
import { concat, encodeFunctionData, stringToHex, toFunctionSelector, toHex } from "viem";
import {
  ARC_DOMAIN, FORWARD_GRACE_MS, FORWARD_HOOK_DATA, expiryBlockSecondsFor, burnBody, burnFromReceiptLogs, feeSchedule, forwardBudget, forwardFallbackOpen,
  forwardPhase, isForwardHook, messageHeader, migrateTransfer, parseForwardFee, parseIrisMessage, secondsUntilBlock, tokenMessengerV2Abi,
} from "../lib/cctp.ts";

// Circle's Forwarding Service. The fixture is a REAL forwarded transfer, Base -> Arc, captured
// 2026-09-27 (burn 0xbc580d9d...e497): Iris's record for it and the DepositForBurn log from its
// Base receipt. Circle minted it on Arc itself (forwardTxHash) and charged feeExecuted == maxFee.
const REAL = {"iris":{"messages":[{"attestation":"0xf8c79165967977b8aa90d91713209d1acd0eeeb46f1098952b3d835a2bdffa633d5beac8752dc364370cc9dcde328f4dced169cc24d6e2599c7bee209863867f1c9d520bd0e227c3c11a06d222e7782d8d5e0b76343751858867730dfafdce21de4cdf903e4bff2038dfdaa20498674d7c8786d54179e6c0cc560f34e8973c4fe71c","message":"0x00000001000000060000001a44d2fedd241f07ce933c713778eccde97450956bde2c787536f2077bb0e8d5ef00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d0000000000000000000000000000000000000000000000000000000000000000000003e8000003e800000001000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000028a49f1294bf48b405a182c2ffd3ea0264e6483a00000000000000000000000000000000000000000000000000000000008ac986000000000000000000000000a5c1ce365ddb5a91ff466774ec4bdf8f97cb9f550000000000000000000000000000000000000000000000000000000000004d000000000000000000000000000000000000000000000000000000000000004d0000000000000000000000000000000000000000000000000000000000016257b7636374702d666f72776172640000000000000000000000000000000000000000","eventNonce":"0x44d2fedd241f07ce933c713778eccde97450956bde2c787536f2077bb0e8d5ef","cctpVersion":2,"status":"complete","decodedMessage":{"sourceDomain":"6","destinationDomain":"26","nonce":"0x44d2fedd241f07ce933c713778eccde97450956bde2c787536f2077bb0e8d5ef","sender":"0x28b5a0e9c621a5badaa536219b3a228c8168cf5d","recipient":"0x28b5a0e9c621a5badaa536219b3a228c8168cf5d","destinationCaller":"0x0000000000000000000000000000000000000000000000000000000000000000","minFinalityThreshold":"1000","finalityThresholdExecuted":"1000","messageBody":"0x00000001000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000028a49f1294bf48b405a182c2ffd3ea0264e6483a00000000000000000000000000000000000000000000000000000000008ac986000000000000000000000000a5c1ce365ddb5a91ff466774ec4bdf8f97cb9f550000000000000000000000000000000000000000000000000000000000004d000000000000000000000000000000000000000000000000000000000000004d0000000000000000000000000000000000000000000000000000000000016257b7636374702d666f72776172640000000000000000000000000000000000000000","decodedMessageBody":{"burnToken":"0x833589fcd6edb6e08f4c7c32d4f71b54bda02913","mintRecipient":"0x28a49f1294bf48b405a182c2ffd3ea0264e6483a","amount":"9095558","messageSender":"0xa5c1ce365ddb5a91ff466774ec4bdf8f97cb9f55","maxFee":"19712","feeExecuted":"19712","expirationBlock":"23222199","hookData":"0x636374702d666f72776172640000000000000000000000000000000000000000"},"decodedCctpXMessageBody":null},"delayReason":null,"forwardState":"COMPLETE","forwardTxHash":"0xb440559b94f1f831f904743b053b14f6335a9e397899822af5934ac609ccd332"}]},"log":{"address":"0x28b5a0e9c621a5badaa536219b3a228c8168cf5d","topics":["0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5","0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913","0x000000000000000000000000a5c1ce365ddb5a91ff466774ec4bdf8f97cb9f55","0x00000000000000000000000000000000000000000000000000000000000003e8"],"data":"0x00000000000000000000000000000000000000000000000000000000008ac98600000000000000000000000028a49f1294bf48b405a182c2ffd3ea0264e6483a000000000000000000000000000000000000000000000000000000000000001a00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004d0000000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000020636374702d666f72776172640000000000000000000000000000000000000000"}};
const LIVE_ROWS = [
  { finalityThreshold: 1000, minimumFee: 0.325, forwardFee: { low: 15705, med: 16098, high: 16582 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 15705, med: 16098, high: 16582 } },
];

test("FORWARD_HOOK_DATA is Circle's documented v0 layout, and the hook test reads v0 and v1 frames alike", () => {
  const v0 = concat([stringToHex("cctp-forward", { size: 24 }), toHex(0, { size: 4 }), toHex(0, { size: 4 })]);
  assert.equal(FORWARD_HOOK_DATA, v0);
  assert.equal(isForwardHook(FORWARD_HOOK_DATA), true);
  assert.equal(isForwardHook(FORWARD_HOOK_DATA.toUpperCase().replace("0X", "0x")), true);
  const v1 = concat([stringToHex("cctp-forward", { size: 24 }), toHex(1, { size: 4 }), toHex(0, { size: 4 })]);
  assert.equal(isForwardHook(v1), true);
  // HyperCore deposits carry extra Circle hook data after the header - still forwarding
  assert.equal(isForwardHook("0x636374702d666f72776172640000000000000000000000000000000000000018e081a3529afc42525477339888fb93b40948f16700000000"), true);
  for (const no of ["0x", "", null, undefined, 42, "0x1234", stringToHex("cctp-forwardX", { size: 32 }), concat([stringToHex("my-custom-hook", { size: 24 }), toHex(1, { size: 4 }), toHex(0, { size: 4 })])]) {
    assert.equal(isForwardHook(no), false, String(no));
  }
});

test("depositForBurnWithHook is in the messenger ABI with Circle's signature, and encodes the hook", () => {
  assert.equal(toFunctionSelector("depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)"), "0x779b432d");
  const data = encodeFunctionData({ abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook",
    args: [5_000_000n, ARC_DOMAIN, `0x${"0".repeat(24)}${"ab".repeat(20)}`, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", `0x${"0".repeat(64)}`, 20_000n, 1000, FORWARD_HOOK_DATA] });
  assert.equal(data.slice(0, 10), "0x779b432d");
  assert.ok(data.endsWith(FORWARD_HOOK_DATA.slice(2)), "the hook bytes are the tail of the calldata");
});

test("parseForwardFee reads the live {low, med, high} and the spec's {low, medium, high}; anything odd is 'not offered'", () => {
  assert.deepEqual(parseForwardFee({ low: 15705, med: 16098, high: 16582 }), { low: 15705n, med: 16098n, high: 16582n });
  assert.deepEqual(parseForwardFee({ low: 90, medium: 110, high: 160 }), { low: 90n, med: 110n, high: 160n });
  assert.deepEqual(parseForwardFee({ low: "71666", med: "84192", high: "84192" }), { low: 71666n, med: 84192n, high: 84192n });
  assert.equal(parseForwardFee(undefined), null);
  assert.equal(parseForwardFee({ low: 1, high: 3 }), null);             // no middle estimate
  assert.equal(parseForwardFee({ low: 5, med: 4, high: 6 }), null);     // out of order
  assert.equal(parseForwardFee({ low: -1, med: 4, high: 6 }), null);
  assert.equal(parseForwardFee({ low: 1.5, med: 4, high: 6 }), null);
  assert.equal(parseForwardFee({ low: 1, med: 2, high: 50_000_001 }), null); // above 50 USDC: malformed, not a price
});

test("feeSchedule carries delivery per mode; rows without it (a lane Circle will not deliver to) mean not offered", () => {
  const f = feeSchedule(LIVE_ROWS);
  assert.equal(f.fastBps, 0.325);
  assert.equal(f.standardBps, 0);
  assert.deepEqual(f.forward.fast, { low: 15705n, med: 16098n, high: 16582n });
  assert.deepEqual(f.forward.standard, { low: 15705n, med: 16098n, high: 16582n });
  // the re-ask without ?forward=true, as the route makes it for Arc -> Plasma (measured)
  assert.deepEqual(feeSchedule([{ finalityThreshold: 1000, minimumFee: 0 }, { finalityThreshold: 2000, minimumFee: 0 }]).forward, { fast: null, standard: null });
});

test("the delivery budget is the high estimate plus 10%, rounded up - the price the quote shows", () => {
  assert.equal(forwardBudget({ low: 15705n, med: 16098n, high: 16582n }), 18_241n);
  assert.equal(forwardBudget({ low: 1n, med: 5n, high: 10n }), 11n);
  assert.equal(forwardBudget({ low: 1n, med: 5n, high: 11n }), 13n);
  assert.equal(forwardBudget({ low: 0n, med: 0n, high: 0n }), 0n);
});

test("forwardPhase maps Circle's state words; unknown words wait rather than guess", () => {
  for (const s of ["COMPLETE", "CONFIRMED", "complete"]) assert.equal(forwardPhase(s), "delivered", s);
  assert.equal(forwardPhase("FAILED"), "failed");
  for (const s of ["PENDING", "", null, undefined, "SOMETHING_NEW", 7]) assert.equal(forwardPhase(s), "pending", String(s));
});

test("forwardFallbackOpen: at once on FAILED, after the grace when pending, five graces when Circle says delivered", () => {
  const t0 = 1_000_000;
  assert.equal(forwardFallbackOpen("FAILED", undefined, t0), true);
  assert.equal(forwardFallbackOpen("PENDING", undefined, t0 + 10 * FORWARD_GRACE_MS), false); // no attestation seen yet
  assert.equal(forwardFallbackOpen(null, t0, t0 + FORWARD_GRACE_MS - 1), false);
  assert.equal(forwardFallbackOpen(null, t0, t0 + FORWARD_GRACE_MS), true);
  assert.equal(forwardFallbackOpen("COMPLETE", t0, t0 + 4 * FORWARD_GRACE_MS), false);
  assert.equal(forwardFallbackOpen("COMPLETE", t0, t0 + 5 * FORWARD_GRACE_MS), true);
  assert.equal(forwardFallbackOpen("PENDING", Number.NaN, t0), false);
});

test("the REAL forwarded message: body carries the hook, and Circle kept the whole maxFee", () => {
  const m = REAL.iris.messages[0];
  const h = messageHeader(m.message);
  assert.equal(h.sourceDomain, 6);
  assert.equal(h.destinationDomain, ARC_DOMAIN);
  assert.equal(h.nonce, m.eventNonce.toLowerCase());
  const b = burnBody(m.message);
  assert.equal(b.hookData, FORWARD_HOOK_DATA);
  assert.equal(isForwardHook(b.hookData), true);
  assert.equal(b.amount, 9_095_558n);
  assert.equal(b.maxFee, 19_712n);
  assert.equal(b.feeExecuted, b.maxFee, "forwarded: feeExecuted == maxFee");
  assert.equal(b.expirationBlock, 23_222_199n);
  assert.equal(b.mintRecipient, "0x28a49f1294bf48b405a182c2ffd3ea0264e6483a");
});

test("parseIrisMessage exposes Circle's delivery state, its mint hash and the decoded hook", () => {
  const p = parseIrisMessage(REAL.iris);
  assert.equal(p.status, "complete");
  assert.equal(p.forwardState, "COMPLETE");
  assert.equal(p.forwardTxHash, "0xb440559b94f1f831f904743b053b14f6335a9e397899822af5934ac609ccd332");
  assert.equal(p.decoded.hookData, FORWARD_HOOK_DATA);
  // shape-checked, never trusted raw
  const bad = { messages: [{ ...REAL.iris.messages[0], forwardState: "<script>", forwardTxHash: "0x1234" }] };
  assert.equal(parseIrisMessage(bad).forwardState, null);
  assert.equal(parseIrisMessage(bad).forwardTxHash, null);
  const plain = { messages: [{ ...REAL.iris.messages[0], forwardState: undefined, forwardTxHash: undefined }] };
  assert.equal(parseIrisMessage(plain).forwardState, null);
});

test("burnFromReceiptLogs reads the hook off the REAL DepositForBurn log; a mangled offset reads as no hook", () => {
  const b = burnFromReceiptLogs([REAL.log]);
  assert.equal(b.hookData, FORWARD_HOOK_DATA);
  assert.equal(b.amount, 9_095_558n);
  assert.equal(b.maxFee, 19_712n);
  assert.equal(b.destinationDomain, ARC_DOMAIN);
  assert.equal(b.minFinalityThreshold, 1000);
  const d = REAL.log.data.slice(2);
  const mangled = { ...REAL.log, data: `0x${d.slice(0, 6 * 64)}${"f".repeat(64)}${d.slice(7 * 64)}` };
  assert.equal(burnFromReceiptLogs([mangled]).hookData, "0x");
  const tooLong = { ...REAL.log, data: `0x${d.slice(0, 7 * 64)}${"0".repeat(62)}ff${d.slice(8 * 64)}` };
  assert.equal(burnFromReceiptLogs([tooLong]).hookData, "0x");
});

test("a stored transfer keeps its delivery fields, and drops malformed ones", () => {
  const base = { v: 2, burnTx: `0x${"ab".repeat(32)}`, sourceDomain: 6, sourceChainId: 8453, destinationChainId: 5042, destinationDomain: 26, amount: "9095558", recipient: "0x28a49f1294bf48b405a182c2ffd3ea0264e6483a", mode: "fast", createdAt: 1, phase: "minted" };
  const t = migrateTransfer({ ...base, forwarded: true, attestedAt: 5, forwardState: "COMPLETE", forwardTx: `0x${"cd".repeat(32)}`, finalizedBy: "circle" });
  assert.equal(t.forwarded, true);
  assert.equal(t.attestedAt, 5);
  assert.equal(t.forwardState, "COMPLETE");
  assert.equal(t.forwardTx, `0x${"cd".repeat(32)}`);
  assert.equal(t.finalizedBy, "circle");
  const u = migrateTransfer({ ...base, forwarded: "yes", forwardState: "not a state", forwardTx: "0x12", finalizedBy: "someone" });
  assert.equal(u.forwarded, undefined);
  assert.equal(u.forwardState, undefined);
  assert.equal(u.forwardTx, undefined);
  assert.equal(u.finalizedBy, undefined);
});

test("expiry on ARB-stack destinations counts Ethereum blocks (Circle's technical guide)", () => {
  assert.equal(expiryBlockSecondsFor(42161), 12);
  assert.equal(expiryBlockSecondsFor(98866), 12);
  assert.equal(expiryBlockSecondsFor(8453), 2);
  assert.equal(expiryBlockSecondsFor(5042), 0.5);
  assert.equal(secondsUntilBlock(1_000n, 0n, 42161), 12_000);
});
