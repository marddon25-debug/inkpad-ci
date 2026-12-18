import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256 } from "viem";
import { selectedArcV3ExecutionPolicy, validateArcV3ExecutionPolicy } from "../lib/arcV3ExecutionPolicy.ts";

const A = n => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
const H = n => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const sample = () => ({ schemaVersion: 1, chainId: 5042, reviewId: "offline-review-only", sourceSetHash: H(1), approvalRecordHash: H(2),
  pins: Object.fromEntries(Object.entries({ launcher: A(11), router: A(12), locker: A(13), library: A(14), factory: "0xf0db7b58379503491d857db50ac9ece64c653918", usdc: "0x3600000000000000000000000000000000000000" }).map(([name, address]) => [name, { address, runtimeHash: keccak256("0x60006000") }])),
  ownership: { launcherOwner: A(21), lockerOwner: A(22) },
  economics: { feeRecipient: A(23), tradeFeeBps: 10, tokenFeeBps: 10, creatorLpFeeBps: 5000, creationFeeUsdcRaw: "0" },
});

test("production selection remains absent even when passed a structurally valid record", () => {
  assert.equal(selectedArcV3ExecutionPolicy(), null);
  assert.equal(selectedArcV3ExecutionPolicy(sample()), null);
  const declared = validateArcV3ExecutionPolicy(sample());
  assert.equal(selectedArcV3ExecutionPolicy(declared), null);
});
test("valid declaration is detached and deeply frozen; declared fingerprints do not grant approval", () => {
  const input = sample(); const p = validateArcV3ExecutionPolicy(input);
  assert.notEqual(p, input); assert.equal(p.chainId, 5042);
  for (const value of [p, p.pins, ...Object.values(p.pins), p.ownership, p.economics]) assert.ok(Object.isFrozen(value));
  input.pins.launcher.runtimeHash = H(999); input.economics.tradeFeeBps = 99;
  assert.equal(p.pins.launcher.runtimeHash, keccak256("0x60006000")); assert.equal(p.economics.tradeFeeBps, 10);
  assert.equal(Object.hasOwn(p, "auditApproved"), false); assert.equal(Object.hasOwn(p, "writeEnabled"), false);
});
for (const [name, change] of [
  ["wrong chain", p => { p.chainId = 5042002; }], ["wrong schema", p => { p.schemaVersion = 2; }],
  ["empty review", p => { p.reviewId = ""; }], ["review control", p => { p.reviewId = "review\n"; }],
  ["review oversized", p => { p.reviewId = "r".repeat(97); }],
  ["unknown approval field", p => { p.auditApproved = true; }], ["missing evidence", p => { delete p.sourceSetHash; }],
  ["zero source fingerprint", p => { p.sourceSetHash = H(0); }], ["malformed review fingerprint", p => { p.approvalRecordHash = "0x12"; }],
  ["unknown pin", p => { p.pins.token = p.pins.library; }], ["absent library", p => { delete p.pins.library; }],
  ["noncanonical factory", p => { p.pins.factory.address = A(44); }], ["noncanonical USDC", p => { p.pins.usdc.address = A(44); }],
  ["overlapping addresses", p => { p.pins.library.address = p.pins.router.address; }],
  ["zero address", p => { p.pins.launcher.address = A(0); }], ["dead address", p => { p.ownership.launcherOwner = A(57005); }],
  ["bad checksum", p => { p.pins.factory.address = "0xf0Db7b58379503491d857dB50AC9ece64c653918"; }],
  ["short address", p => { p.pins.router.address = "0x123"; }], ["missing runtime", p => { delete p.pins.locker.runtimeHash; }],
  ["zero runtime", p => { p.pins.library.runtimeHash = H(0); }], ["pin unknown field", p => { p.pins.library.approved = true; }],
  ["owner overlaps component", p => { p.ownership.launcherOwner = p.pins.router.address; }],
  ["recipient overlaps component", p => { p.economics.feeRecipient = p.pins.locker.address; }],
  ["pending owner cannot be admitted", p => { p.ownership.launcherPendingOwner = A(32); }],
  ["trade range", p => { p.economics.tradeFeeBps = 101; }], ["token range", p => { p.economics.tokenFeeBps = 201; }],
  ["LP range", p => { p.economics.creatorLpFeeBps = 10001; }], ["fractional BPS", p => { p.economics.tradeFeeBps = 0.1; }],
  ["string BPS", p => { p.economics.tradeFeeBps = "10"; }], ["negative BPS", p => { p.economics.tradeFeeBps = -1; }],
  ["negative zero BPS", p => { p.economics.tradeFeeBps = -0; }], ["NaN BPS", p => { p.economics.tradeFeeBps = NaN; }],
  ["numeric fee", p => { p.economics.creationFeeUsdcRaw = 0; }], ["padded fee", p => { p.economics.creationFeeUsdcRaw = "00"; }],
  ["decimal fee", p => { p.economics.creationFeeUsdcRaw = "0.1"; }], ["exponent fee", p => { p.economics.creationFeeUsdcRaw = "1e6"; }],
  ["negative fee", p => { p.economics.creationFeeUsdcRaw = "-1"; }], ["overflow fee", p => { p.economics.creationFeeUsdcRaw = (1n << 256n).toString(); }],
]) test(`policy rejects ${name}`, () => { const p = sample(); change(p); assert.throws(() => validateArcV3ExecutionPolicy(p), /Invalid Arc V3 execution policy/); });

test("prototype-bearing records, symbol keys and accessor properties are not trusted", () => {
  const inherited = Object.assign(Object.create({ approved: true }), sample());
  assert.throws(() => validateArcV3ExecutionPolicy(inherited));
  const symbol = sample(); symbol[Symbol("activation")] = true; assert.throws(() => validateArcV3ExecutionPolicy(symbol));
  const accessor = sample(); let accessed = false;
  Object.defineProperty(accessor.pins.library, "runtimeHash", { get() { accessed = true; return H(3); } });
  assert.throws(() => validateArcV3ExecutionPolicy(accessor)); assert.equal(accessed, false);
});
test("entire uint256 fee remains exact and shared reviewed owner/treasury is not silently prohibited", () => {
  const p = sample(); p.economics.creationFeeUsdcRaw = ((1n << 256n) - 1n).toString();
  p.ownership.lockerOwner = p.ownership.launcherOwner; p.economics.feeRecipient = p.ownership.launcherOwner;
  const result = validateArcV3ExecutionPolicy(p); assert.equal(result.economics.creationFeeUsdcRaw, ((1n << 256n) - 1n).toString());
  assert.equal(result.economics.feeRecipient, result.ownership.launcherOwner);
});
