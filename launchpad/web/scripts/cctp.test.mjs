import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress } from "viem";
import {
  ARC_CHAIN_ID, ARC_DOMAIN, ARC_LANE, ARC_USDC, BLOCK_SECONDS, CCTP_V2, DEFAULT_BRIDGE_FEE_BPS, FINALITY, MAX_BRIDGE_FEE_BPS, RPC_ALTERNATES,
  addressToBytes32, blockSecondsFor, bpsPercent, bridgeFeeConfig, bridgeFeeFor, burnBody, burnFromReceiptLogs, bytes32ToAddress, feeSchedule, fmtDuration, fmtRange, formatNative, formatUsdc,
  BRIDGE_FLOW_GAS, MAX_GAS_RESERVE, MIN_GAS_RESERVE, attestationComplete, gasReserveUsdc, irisDelayReason, isSafeRecipient, isTerminal, maxFeeFor, messageHeader, migrateTransfer, parseIrisMessage, parseUsdc, pollDelayMs, secondsUntilBlock,
  transferId, typicalSeconds,
} from "../lib/cctp.ts";
import { CCTP_SOURCE_CHAINS } from "../lib/generated/cctpChains.ts";

// ── amounts ──
test("parseUsdc accepts plain decimals up to 6 places and rejects everything else", () => {
  assert.equal(parseUsdc("12.5"), 12_500_000n);
  assert.equal(parseUsdc("0.000001"), 1n);
  assert.equal(parseUsdc(".5"), 500_000n);
  assert.equal(parseUsdc("1."), 1_000_000n);
  assert.equal(parseUsdc("00.5"), 500_000n);
  assert.equal(parseUsdc("1000"), 1_000_000_000n);
  assert.equal(parseUsdc("  7 "), 7_000_000n);
  assert.equal(parseUsdc("123456789012345678901234567890"), 123456789012345678901234567890000000n);
  // a 7th decimal is refused, never rounded - a rounded amount is not the amount the user typed
  assert.equal(parseUsdc("0.0000001"), null);
  assert.equal(parseUsdc(""), null);
  assert.equal(parseUsdc("1e5"), null);
  assert.equal(parseUsdc("1,000"), null);
  assert.equal(parseUsdc("12,5"), null);
  assert.equal(parseUsdc("-1"), null);
  assert.equal(parseUsdc("0x10"), null);
});
test("formatUsdc / formatNative round-trip and group thousands", () => {
  assert.equal(formatUsdc(12_500_000n), "12.5");
  assert.equal(formatUsdc(1_000_000_000n), "1,000");
  assert.equal(formatUsdc(1n), "0.000001");
  assert.equal(formatUsdc(0n), "0");
  assert.equal(formatUsdc(10_000_000_000_000n, 0), "10,000,000");
  assert.equal(parseUsdc(formatUsdc(123_456_789n).replace(/,/g, "")), 123_456_789n);
  assert.equal(formatNative(0n), "0");
  assert.equal(formatNative(4_162_000_000_000_000n), "0.0042");
  assert.equal(formatNative(1n), "<0.0001");
});

// ── fees ──
test("maxFeeFor is ceil(amount × bps) plus one base unit of headroom, exact to 6 decimals of a bp", () => {
  assert.equal(maxFeeFor(100_000_000n, 0.325), 3_251n);  // 100 USDC at 0.325 bps = 0.00325 USDC + 1 unit
  assert.equal(maxFeeFor(100_000_000n, 0.25), 2_501n);   // the user's real Ethereum→Arc burn carried exactly 2501
  assert.equal(maxFeeFor(100_000_000n, 0), 0n);          // standard: free, no headroom either
  assert.equal(maxFeeFor(1n, 0.25), 2n);                 // ceil(1 × 0.25 / 1e4) = 1, plus 1
  assert.equal(maxFeeFor(10_000_000_000_000n, 3.25), 3_250_000_001n); // the per-message limit at Linea's rate
  assert.equal(maxFeeFor(10_000_000_000_000n, 0.12344), 123_440_001n); // 5-decimal bps stays exact (was under-quoted by 4-decimal scaling)
  assert.throws(() => maxFeeFor(1n, -1));
  assert.throws(() => maxFeeFor(1n, Number.NaN));
});
test("feeSchedule reads Circle's rows; a missing or null fast fee means fast is NOT offered (never free)", () => {
  // rows without `forwardFee` (no ?forward=true, or a lane Circle does not deliver to): no delivery offered
  const noFwd = { fast: null, standard: null };
  assert.deepEqual(feeSchedule([{ finalityThreshold: 1000, minimumFee: 0.325 }, { finalityThreshold: 2000, minimumFee: 0 }]), { fastBps: 0.325, standardBps: 0, forward: noFwd });
  assert.deepEqual(feeSchedule([{ finalityThreshold: 2000, minimumFee: 0 }]), { fastBps: null, standardBps: 0, forward: noFwd });
  assert.deepEqual(feeSchedule([{ finalityThreshold: 1000, minimumFee: null }, { finalityThreshold: 2000, minimumFee: 0 }]), { fastBps: null, standardBps: 0, forward: noFwd });
  assert.deepEqual(feeSchedule([{ finalityThreshold: 1000, minimumFee: "bad" }, { finalityThreshold: 2000, minimumFee: "0.1" }]), { fastBps: null, standardBps: 0.1, forward: noFwd });
  assert.throws(() => feeSchedule({ error: "nope" }));
});

// ── Circle's attestation API, exact payloads captured from iris-api.circle.com ──
const PENDING = { messages: [{ attestation: "PENDING", message: null, eventNonce: "0xf9c2d7fb675a5f25ab97fc17874dd76d800ce6bb15981b33f4ce75b5dfff9a88", cctpVersion: 2, status: "pending_confirmations", decodedMessage: null, delayReason: null }], sourceTxHash: "0xed80" };
// A real Base → Polygon standard transfer (2026-09-15).
const MESSAGE_BASE_POLYGON = "0x000000010000000600000007fe234ef9e268a0f388ed5dd2b8730d9319dc63d78b6432203321cdca2099807200000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d0000000000000000000000000000000000000000000000000000000000000000000007d0000007d000000001000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000e7eb1cc8f53ac977470947d22aeb320525faee2d0000000000000000000000000000000000000000000000000000000020c855800000000000000000000000001231deb6f5749ef6ce6943a275a1d3e7486f4eae000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
// The user's real Ethereum → ARC fast transfer of 100 USDC (2026-09-16, burn 0xcc0b564a…).
const MESSAGE_ETH_ARC = "0x00000001000000000000001a262299b28069c4f084accbfad71ea11e2223dd7054eb534dd16971ad5714e53f00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d0000000000000000000000000000000000000000000000000000000000000000000003e8000003e800000001000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48000000000000000000000000a6274c9b22c127143b201294eddc51c3444444440000000000000000000000000000000000000000000000000000000005f5e100000000000000000000000000a6274c9b22c127143b201294eddc51c34444444400000000000000000000000000000000000000000000000000000000000009c500000000000000000000000000000000000000000000000000000000000009c40000000000000000000000000000000000000000000000000000000001440f5b";
const COMPLETE = { messages: [{
  attestation: `0x${"d3".repeat(130)}`, message: MESSAGE_BASE_POLYGON, eventNonce: "0xfe234ef9e268a0f388ed5dd2b8730d9319dc63d78b6432203321cdca20998072", cctpVersion: 2, status: "complete",
  decodedMessage: { sourceDomain: "6", destinationDomain: "7", nonce: "0xfe234ef9e268a0f388ed5dd2b8730d9319dc63d78b6432203321cdca20998072",
    sender: "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d", recipient: "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
    destinationCaller: "0x0000000000000000000000000000000000000000000000000000000000000000", minFinalityThreshold: "2000", finalityThresholdExecuted: "2000",
    decodedMessageBody: { burnToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", mintRecipient: "0xe7eb1cc8f53ac977470947d22aeb320525faee2d", amount: "550000000", messageSender: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae", maxFee: "0", feeExecuted: "0", expirationBlock: "0", hookData: null } },
  delayReason: null }], sourceTxHash: "0x0e72" };

test("parseIrisMessage: pending burn has no attestation and keeps polling state", () => {
  const m = parseIrisMessage(PENDING);
  assert.equal(m.status, "pending_confirmations");
  assert.equal(m.attestation, null);
  assert.equal(m.message, null);
  assert.equal(m.version, 2);
  assert.equal(m.eventNonce, "0xf9c2d7fb675a5f25ab97fc17874dd76d800ce6bb15981b33f4ce75b5dfff9a88");
  assert.equal(m.decoded, null);
});
test("parseIrisMessage: complete burn exposes attestation, message and the decoded body as strings", () => {
  const m = parseIrisMessage(COMPLETE);
  assert.equal(m.status, "complete");
  assert.equal(m.message, MESSAGE_BASE_POLYGON);
  assert.deepEqual(m.decoded, { sourceDomain: 6, destinationDomain: 7, mintRecipient: "0xe7eb1cc8f53ac977470947d22aeb320525faee2d", amount: "550000000", feeExecuted: "0", minFinalityThreshold: 2000, finalityThresholdExecuted: 2000, expirationBlock: "0", hookData: null }); // this capture predates Iris returning hookData
  assert.equal(m.forwardState, null);
  assert.doesNotThrow(() => JSON.stringify(m)); // no bigint anywhere: the server proxies this to the browser
});
test("parseIrisMessage: a 'complete' status without an attestation is NOT treated as complete; unknown shapes are null", () => {
  assert.equal(parseIrisMessage({ messages: [{ ...COMPLETE.messages[0], attestation: "PENDING" }] }).status, "pending_confirmations");
  assert.equal(parseIrisMessage(null), null);
  assert.equal(parseIrisMessage({ error: "Message not found for provided parameters" }), null);
  assert.equal(parseIrisMessage({ messages: [] }), null);
});

test("attestationComplete: the browser's direct probe only short-circuits on a clear answer", () => {
  // The whole point of the probe is to skip a round trip while waiting. It may only do that on
  // a definite no; every other case has to fall through to the server, so they answer null.
  assert.equal(attestationComplete(PENDING), false);
  assert.equal(attestationComplete(COMPLETE), true);
  assert.equal(attestationComplete(null), null, "no body");
  assert.equal(attestationComplete({}), null, "no messages key");
  assert.equal(attestationComplete({ messages: [] }), null, "Circle has no record yet");
  assert.equal(attestationComplete({ error: "Message not found for provided parameters" }), null);
  assert.equal(attestationComplete({ messages: [{ attestation: "0xd3d3", message: "0xbeef" }] }), null, "row with no status");
  assert.equal(attestationComplete({ messages: [null] }), null);
  // "complete" with nothing to submit is not complete - same bar parseIrisMessage applies.
  assert.equal(attestationComplete({ messages: [{ ...COMPLETE.messages[0], attestation: "PENDING" }] }), false);
  assert.equal(attestationComplete({ messages: [{ ...COMPLETE.messages[0], message: null }] }), false);
  // A transaction carrying SEVERAL burns must defer to the server, whatever the rows say: the
  // authoritative read acts on messages[0] alone, and a fast path that can disagree with it
  // pinned such a transfer in "burned" with no way out.
  assert.equal(attestationComplete({ messages: [COMPLETE.messages[0], PENDING.messages[0]] }), null);
  assert.equal(attestationComplete({ messages: [COMPLETE.messages[0], COMPLETE.messages[0]] }), null);
  assert.equal(attestationComplete({ messages: [PENDING.messages[0], PENDING.messages[0]] }), null);
  // ...and the single-row verdict still matches what parseIrisMessage would conclude.
  for (const body of [PENDING, COMPLETE, { messages: [{ ...COMPLETE.messages[0], attestation: "PENDING" }] }]) {
    assert.equal(attestationComplete(body), parseIrisMessage(body)?.status === "complete");
  }
});

test("irisDelayReason: a flagged delay ends the fast path, because only the full status carries the sentence", () => {
  assert.equal(irisDelayReason(PENDING), null);
  assert.equal(irisDelayReason(COMPLETE), null);
  assert.equal(irisDelayReason(null), null);
  assert.equal(irisDelayReason({ messages: [{ ...PENDING.messages[0], delayReason: "high_traffic" }] }), "high_traffic");
  assert.equal(irisDelayReason({ messages: [{ ...PENDING.messages[0], delayReason: "   " }] }), null, "blank is not a reason");
  assert.equal(irisDelayReason({ messages: [PENDING.messages[0], { ...PENDING.messages[0], delayReason: "chain_congestion" }] }), "chain_congestion");
});

// ── message + body ──
test("messageHeader reads version/domains/nonce/finality from real CCTP V2 messages", () => {
  assert.deepEqual(messageHeader(MESSAGE_BASE_POLYGON), { version: 1, sourceDomain: 6, destinationDomain: 7, nonce: "0xfe234ef9e268a0f388ed5dd2b8730d9319dc63d78b6432203321cdca20998072", minFinalityThreshold: 2000, finalityThresholdExecuted: 2000 });
  assert.deepEqual(messageHeader(MESSAGE_ETH_ARC), { version: 1, sourceDomain: 0, destinationDomain: ARC_DOMAIN, nonce: "0x262299b28069c4f084accbfad71ea11e2223dd7054eb534dd16971ad5714e53f", minFinalityThreshold: 1000, finalityThresholdExecuted: 1000 });
  assert.throws(() => messageHeader("0x1234"));
  assert.throws(() => messageHeader("not hex"));
  assert.throws(() => messageHeader(MESSAGE_ETH_ARC.slice(0, -1))); // odd-length hex
});
test("burnBody reads the BurnMessageV2 body: the user's fast transfer carries an Arc expiry block", () => {
  const b = burnBody(MESSAGE_ETH_ARC);
  assert.equal(b.bodyVersion, 1);
  assert.equal(b.burnToken, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
  assert.equal(b.mintRecipient, "0xa6274c9b22c127143b201294eddc51c344444444");
  assert.equal(b.amount, 100_000_000n);
  assert.equal(b.maxFee, 2501n);
  assert.equal(b.feeExecuted, 2500n);
  assert.equal(b.expirationBlock, 21237595n);
  assert.equal(burnBody(MESSAGE_BASE_POLYGON).expirationBlock, 0n); // standard: never expires
  assert.throws(() => burnBody(`0x${"00".repeat(150)}`));
});

// ── receipt verification (logs captured from the Base fork burn on 2026-09-16) ──
const FORK_LOGS = [
  { address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", "0x00000000000000000000000051c72848c68a965f66fa7a88855f9f7784502a7f", "0x000000000000000000000000fd78ee919681417d192449715b2594ab58f5d002"], data: "0x0000000000000000000000000000000000000000000000000000000005f5e100" },
  { address: "0x81d40f21f12a8f0e3252bccb954d722d4c464b64", topics: ["0x8c5261668696ce22758910d05bab8f186d6eb247ceac2af2e82c7dc17669b036"], data: "0x00" },
  { address: "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d", topics: ["0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5", "0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x00000000000000000000000051c72848c68a965f66fa7a88855f9f7784502a7f", "0x00000000000000000000000000000000000000000000000000000000000003e8"],
    data: "0x0000000000000000000000000000000000000000000000000000000005f5e100000000000000000000000000a6274c9b22c127143b201294eddc51c344444444000000000000000000000000000000000000000000000000000000000000001a00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000cb300000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000000" },
];
test("burnFromReceiptLogs finds Circle's DepositForBurn and decodes it; a cancel/self-transfer receipt yields null", () => {
  const b = burnFromReceiptLogs(FORK_LOGS);
  assert.deepEqual(b, { burnToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", depositor: "0x51c72848c68a965f66fa7a88855f9f7784502a7f", minFinalityThreshold: 1000, amount: 100_000_000n, mintRecipient: "0xa6274c9b22c127143b201294eddc51c344444444", destinationDomain: ARC_DOMAIN, maxFee: 3251n, hookData: "0x" }); // a plain depositForBurn: no hook
  assert.equal(burnFromReceiptLogs([]), null);
  assert.equal(burnFromReceiptLogs([FORK_LOGS[0]]), null);
  // same topic from a different contract is NOT a Circle burn
  assert.equal(burnFromReceiptLogs([{ ...FORK_LOGS[2], address: "0x0000000000000000000000000000000000000001" }]), null);
});

// ── recipients ──
test("isSafeRecipient: checksummed and lowercase pass, a corrupted checksum fails", () => {
  const good = getAddress("0xa6274c9b22c127143b201294eddc51c344444444");
  assert.equal(isSafeRecipient(good), true);
  assert.equal(isSafeRecipient(good.toLowerCase()), true);
  const corrupted = good.slice(0, -1) + (good.endsWith("4") ? "5" : "4");
  assert.equal(isSafeRecipient(corrupted), false);
  assert.equal(isSafeRecipient("0x1234"), false);
  assert.equal(isSafeRecipient(undefined), false);
});
test("addressToBytes32 / bytes32ToAddress round-trip and reject non-address input", () => {
  const b = addressToBytes32(CCTP_V2.tokenMessenger);
  assert.equal(b, "0x00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d");
  assert.equal(bytes32ToAddress(b), CCTP_V2.tokenMessenger.toLowerCase());
  assert.throws(() => addressToBytes32("0x1234"));
  assert.throws(() => bytes32ToAddress(`0x${"ff".repeat(32)}`)); // high bytes set: not an address
});

// ── transfer records ──
test("migrateTransfer upgrades v1 rows and validates v2 rows", () => {
  const v1 = { id: "6:0xabc", sourceChainId: 8453, sourceDomain: 6, burnTx: `0x${"ab".repeat(32)}`, amount: "999900000", recipient: "0x1D125F42ED85B70ADD92F06AC935714C54966FBC", mode: "fast", createdAt: 1, mintedAmount: "999867504", mintedAt: 2 };
  const t = migrateTransfer(v1);
  assert.equal(t.v, 2); assert.equal(t.phase, "minted"); assert.equal(t.recipient, "0x1d125f42ed85b70add92f06ac935714c54966fbc"); assert.equal(t.mode, "fast"); assert.equal(t.id, transferId(6, v1.burnTx));
  // a record from before the two-way bridge was a transfer INTO Arc
  assert.equal(t.destinationChainId, ARC_CHAIN_ID); assert.equal(t.destinationDomain, ARC_DOMAIN);
  assert.equal(migrateTransfer({ ...t, destinationChainId: 8453, destinationDomain: 6 }).destinationDomain, 6);
  assert.equal(migrateTransfer({ ...v1, mintedAt: undefined, arcTx: `0x${"cd".repeat(32)}` }).phase, "minting");
  assert.equal(migrateTransfer({ ...v1, mintedAt: undefined }).phase, "burned");
  assert.equal(migrateTransfer({ ...t, phase: "attested" }).phase, "attested");
  assert.equal(migrateTransfer({ burnTx: "nope" }), null);
  assert.equal(migrateTransfer(null), null);
  assert.equal(transferId(6, "0xABCDEF"), transferId(6, "0xabcdef"));
});
test("pollDelayMs: fast right after a burn, backing off with age, never for terminal phases", () => {
  const t0 = 1_000_000;
  const base = { createdAt: t0, phase: "burned" };
  assert.equal(pollDelayMs(base, t0 + 10_000), 1_000);   // the first minute decides the wall-clock
  assert.equal(pollDelayMs(base, t0 + 90_000), 2_000);
  assert.equal(pollDelayMs(base, t0 + 5 * 60_000), 5_000);
  assert.equal(pollDelayMs(base, t0 + 30 * 60_000), 15_000);
  assert.equal(pollDelayMs(base, t0 + 2 * 3_600_000), 60_000);
  assert.equal(pollDelayMs({ ...base, phase: "minting" }, t0 + 2 * 3_600_000), 2_000);
  assert.equal(pollDelayMs({ ...base, notFoundSince: t0 }, t0 + 31 * 60_000), 120_000);
  assert.equal(pollDelayMs({ ...base, phase: "minted" }, t0), Number.POSITIVE_INFINITY);
  for (const p of ["minted", "cancelled", "failed", "not_arc", "unknown"]) assert.equal(isTerminal(p), true);
  for (const p of ["submitted", "burned", "attested", "minting"]) assert.equal(isTerminal(p), false);
});

// ── estimates ──
test("typicalSeconds / fmtRange / expiry helpers", () => {
  assert.deepEqual(typicalSeconds(0, "fast"), [8, 30]);
  assert.deepEqual(typicalSeconds(0, "standard"), [780, 1140]);
  assert.deepEqual(typicalSeconds(1, "standard"), [15, 40]);
  assert.equal(fmtRange([780, 1140]), "~13 min to 19 min");
  assert.equal(fmtRange([8, 30]), "~8s to 30s");
  assert.equal(secondsUntilBlock(21237595n, 21065329n), 86133);
  assert.equal(secondsUntilBlock(1_000n, 0n, 1), 12_000);     // Ethereum: 12 s blocks
  // Arbitrum: a CCTP expiry there counts ETHEREUM blocks (Circle's technical guide), so 12 s,
  // not Arbitrum's own 0.25 s - the old 250 s made every fast message look ~48x closer to expiry.
  assert.equal(secondsUntilBlock(1_000n, 0n, 42161), 12_000);
  assert.equal(blockSecondsFor(999999), 2);                    // unknown chain: a conservative default
  assert.equal(BLOCK_SECONDS[ARC_CHAIN_ID], 0.5);
  assert.ok(secondsUntilBlock(10n, 20n) < 0);
  assert.equal(fmtDuration(86133), "23 h 56 min");
  assert.equal(fmtDuration(59), "59s");
  assert.equal(fmtDuration(-5), "0s");
});

// ── the generated, on-chain-verified source list ──
test("generated CCTP source list is well-formed: unique ids/domains, 0x USDC, https RPCs, never Arc itself", () => {
  assert.ok(CCTP_SOURCE_CHAINS.length >= 10, `only ${CCTP_SOURCE_CHAINS.length} chains - re-run scripts/cctp-discover.mjs`);
  const ids = new Set(), domains = new Set();
  for (const c of CCTP_SOURCE_CHAINS) {
    assert.ok(!ids.has(c.id) && !domains.has(c.domain), `duplicate ${c.name}`); ids.add(c.id); domains.add(c.domain);
    assert.notEqual(c.id, ARC_CHAIN_ID); assert.notEqual(c.domain, ARC_DOMAIN);
    assert.match(c.usdc, /^0x[0-9a-fA-F]{40}$/); assert.notEqual(c.usdc.toLowerCase(), ARC_USDC);
    assert.match(c.rpc, /^https:\/\//); assert.match(c.explorer, /^https:\/\//);
    assert.match(c.burnLimitPerMessage, /^\d+$/); assert.ok(BigInt(c.burnLimitPerMessage) > 0n);
  }
  const by = Object.fromEntries(CCTP_SOURCE_CHAINS.map((c) => [c.id, c]));
  assert.equal(by[1]?.usdc, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"); assert.equal(by[1]?.domain, 0);
  assert.equal(by[8453]?.usdc, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"); assert.equal(by[8453]?.domain, 6);
  assert.equal(by[42161]?.usdc, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"); assert.equal(by[42161]?.domain, 3);
  assert.equal(FINALITY.fast, 1000); assert.equal(FINALITY.standard, 2000);
});

test("Arc lane + RPC alternates are well-formed", () => {
  assert.equal(ARC_LANE.id, ARC_CHAIN_ID); assert.equal(ARC_LANE.domain, ARC_DOMAIN); assert.equal(ARC_LANE.usdc, ARC_USDC); assert.equal(ARC_LANE.multicall3, true);
  assert.ok(BigInt(ARC_LANE.burnLimitPerMessage) > 0n);
  for (const [id, urls] of Object.entries(RPC_ALTERNATES)) { assert.ok(Number(id) > 0); assert.ok(urls.length >= 1); for (const u of urls) assert.match(u, /^https:\/\//); }
  assert.ok(RPC_ALTERNATES[ARC_CHAIN_ID].length >= 2);
  assert.deepEqual(typicalSeconds(ARC_DOMAIN, "standard"), [30, 180]);
});

// ── the platform's own (disclosed) fee ──
test("bridgeFeeConfig fails closed: no recipient, a bad recipient or an out-of-range rate means NO fee", () => {
  const good = "0xa6274c9b22C127143B201294EDdc51C344444444";
  assert.deepEqual(bridgeFeeConfig({ bps: "200", recipient: good }), { bps: 200, recipient: good.toLowerCase() });
  assert.deepEqual(bridgeFeeConfig({ recipient: good }), { bps: DEFAULT_BRIDGE_FEE_BPS, recipient: good.toLowerCase() });
  assert.equal(DEFAULT_BRIDGE_FEE_BPS, 110); // 1.10% since 2026-10-29, = lib/bridge/fee.ts BRIDGE_FEE_DEFAULT_BPS
  for (const bad of [undefined, "", "0x0000000000000000000000000000000000000000", "0x1234", "not an address"]) {
    assert.deepEqual(bridgeFeeConfig({ bps: "200", recipient: bad }), { bps: 0, recipient: null });
  }
  for (const bad of ["-1", "abc", String(MAX_BRIDGE_FEE_BPS + 1), "10000"]) {
    assert.deepEqual(bridgeFeeConfig({ bps: bad, recipient: good }), { bps: 0, recipient: null }, `rate ${bad} must be refused`);
  }
});
test("bridgeFeeFor rounds DOWN, so the fee can never exceed the advertised rate", () => {
  assert.equal(bridgeFeeFor(100_000_000n, 200), 2_000_000n);           // 100 USDC → 2.00
  assert.equal(bridgeFeeFor(250_000_000n, 200), 5_000_000n);           // 250 USDC → 5.00
  assert.equal(bridgeFeeFor(1n, 200), 0n);                             // dust: rounds to nothing, never up
  assert.equal(bridgeFeeFor(12_345_678n, 200), 246_913n);              // 2% of 12.345678, truncated
  assert.ok(bridgeFeeFor(999_999_999n, 200) * 10_000n <= 999_999_999n * 200n);
  for (const bps of [0, -1, MAX_BRIDGE_FEE_BPS + 1, 1.5, Number.NaN]) assert.equal(bridgeFeeFor(100_000_000n, bps), 0n);
  assert.equal(bridgeFeeFor(0n, 200), 0n);
  assert.equal(bpsPercent(200), "2%"); assert.equal(bpsPercent(250), "2.50%"); assert.equal(bpsPercent(25), "0.25%");
});
test("the fee recipient is held to the same checksum bar as an address a user types", () => {
  const good = "0xa6274c9b22C127143B201294EDdc51C344444444";           // the configured recipient
  assert.equal(bridgeFeeConfig({ recipient: good }).recipient, good.toLowerCase());
  assert.equal(bridgeFeeConfig({ recipient: good }).bps, DEFAULT_BRIDGE_FEE_BPS);
  // One character changed: still 40 hex digits, still shaped like an address, checksum broken.
  // 2% of every bridge to an unrecoverable address is the thing this must never wave through.
  const typo = "0xa6274c9b22C127143B201294EDdc51C344444445";
  assert.equal(bridgeFeeConfig({ recipient: typo }).recipient, null, "broken checksum => NO fee, fails closed");
  assert.equal(bridgeFeeConfig({ recipient: typo }).bps, 0);
  // All-lowercase carries no checksum to verify, so it is accepted exactly as before.
  assert.equal(bridgeFeeConfig({ recipient: good.toLowerCase() }).recipient, good.toLowerCase());
  // ...and the existing refusals still hold.
  assert.equal(bridgeFeeConfig({ recipient: "0x" + "0".repeat(40) }).recipient, null);
  assert.equal(bridgeFeeConfig({ recipient: "" }).recipient, null);
  assert.equal(bridgeFeeConfig({ recipient: good, bps: String(MAX_BRIDGE_FEE_BPS + 1) }).recipient, null);
});
test("Circle's fee cap is quoted and authorised on the SAME number: the burned amount", () => {
  // The quote shows maxFeeFor(burn); the burn must not authorise maxFeeFor(amount), which is
  // larger by the platform fee's share and exceeds the cap the user was shown.
  const amount = 250_000_000n;
  const burn = amount - bridgeFeeFor(amount, DEFAULT_BRIDGE_FEE_BPS);
  const quoted = maxFeeFor(burn, 0.325);
  assert.ok(maxFeeFor(amount, 0.325) > quoted, "the pre-fee amount really does authorise more");
  assert.equal(quoted, 8_037n); // at the 1.1% default: burn 247.25 USDC → maxFeeFor(burn, 0.325 bps)
  // And the limit a lane advertises applies to what depositForBurn carries, not to what was typed.
  const laneLimit = 10_000_000_000_000n;
  assert.ok(amount - bridgeFeeFor(amount, DEFAULT_BRIDGE_FEE_BPS) <= laneLimit);
});
test("the Arc gas reserve: max never hands over the coin that pays to hand it over", () => {
  // On Arc the asset and the gas are the same balance, so "max" must keep enough back to sign
  // approve + fee transfer + burn. Measured: ~230k gas costs about 0.0055 USDC there.
  const at = (gwei) => gasReserveUsdc(BigInt(gwei) * 1_000_000_000n * BRIDGE_FLOW_GAS);
  assert.equal(gasReserveUsdc(0n), MIN_GAS_RESERVE, "a zero price still keeps the floor back");
  assert.equal(gasReserveUsdc(-5n), MIN_GAS_RESERVE, "nonsense in, floor out - never 0");
  assert.equal(at(1), MIN_GAS_RESERVE, "cheap gas rounds up to the 0.01 floor");
  assert.equal(at(50), 16_000n, "50 gwei × 320k = 0.016 USDC");
  assert.equal(at(100_000), MAX_GAS_RESERVE, "a price spike is capped at 0.50 USDC, not the balance");
  // Rounds UP: reserving a hair too much costs a fraction of a cent; too little costs a
  // failed transaction the user pays for in confusion.
  assert.equal(gasReserveUsdc(20_000_000_000_000_000n), 20_000n);        // 0.02 USDC exactly
  assert.equal(gasReserveUsdc(20_000_000_000_000_000n + 1n), 20_001n);   // one wei more rounds up
  // The reserve is always spendable out of a real balance, never more than it.
  for (const gwei of [1, 10, 50, 500, 5_000]) assert.ok(at(gwei) <= MAX_GAS_RESERVE && at(gwei) >= MIN_GAS_RESERVE);
});
test("the quote adds up: what the user parts with = platform fee + burn, and the burn covers Circle's fee", () => {
  const amount = 250_000_000n;                       // the user types 250
  const fee = bridgeFeeFor(amount, 200);             // 5.00 to the operator, disclosed
  const burn = amount - fee;                         // 245.00 is burned
  const circle = maxFeeFor(burn, 0.325);             // Circle's cut comes out of the burn
  assert.equal(fee, 5_000_000n);
  assert.equal(burn, 245_000_000n);
  assert.equal(fee + burn, amount, "no third destination for the money");
  assert.ok(burn - circle > 0n);
  assert.equal(circle, 7_964n);                            // ceil(245 × 0.325 bps) + 1 unit of headroom
  assert.equal(formatUsdc(burn - circle), "244.992036");   // exactly what "You receive" shows
});
