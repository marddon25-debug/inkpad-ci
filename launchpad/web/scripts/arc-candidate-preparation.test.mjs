import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ArcCandidateDraftError, prepareArcCandidateDraft, parseArcCandidateUsdc,
  parseArcCandidateTaxPercent, validateArcCandidateUrl, arcCandidateSqrtPriceAtTick,
  ARC_CANDIDATE_INITIAL_SUPPLY, ARC_CANDIDATE_MIN_TICK, ARC_CANDIDATE_MAX_TICK,
  ARC_CANDIDATE_MIN_USABLE_TICK, ARC_CANDIDATE_MAX_USABLE_TICK,
  ARC_CANDIDATE_MIN_SQRT_PRICE, ARC_CANDIDATE_MAX_SQRT_PRICE,
} from "../lib/arcCandidatePreparation.ts";

const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const SCALE = 1_000_000n;
const MAX_INT128 = (1n << 127n) - 1n;
const draft = (overrides = {}) => ({ name: "Arc Test", symbol: "ARC", initialFdvUsdc: "2500", milestoneFdvUsdc: "69000", openingUsdc: "40", buyTaxPercent: "1", sellTaxPercent: "2.5", tokenIsCurrency0: true, ...overrides });
const prepare = (overrides = {}) => prepareArcCandidateDraft(draft(overrides));
function fails(fn, field, code) {
  assert.throws(fn, error => error instanceof ArcCandidateDraftError && (!field || error.field === field) && (!code || error.code === code) && error.message.length > 10);
}
function usdcText(raw) {
  return `${raw / SCALE}.${(raw % SCALE).toString().padStart(6, "0")}`;
}
function ratio(value) { return { n: BigInt(value.numerator), d: BigInt(value.denominator) }; }
function compare(a, b) { return a.n * b.d < b.n * a.d ? -1 : a.n * b.d > b.n * a.d ? 1 : 0; }
function atTick(tick, token0) {
  const sqrt = arcCandidateSqrtPriceAtTick(tick);
  return token0 ? { n: sqrt * sqrt * 10n ** 21n, d: Q192 } : { n: Q192 * 10n ** 21n, d: sqrt * sqrt };
}

test("valid draft keeps normalized metadata and exact amount/policy fields", () => {
  const result = prepare({ website: "HTTPS://Example.COM/path", imageUrl: "https://example.com/image.png", description: "A local draft." });
  assert.equal(result.name, "Arc Test"); assert.equal(result.symbol, "ARC");
  assert.equal(result.buyTaxBps, 100); assert.equal(result.sellTaxBps, 250);
  assert.equal(result.openingQuoteRaw, "40000000");
  assert.deepEqual(result.metadata, { website: "https://example.com/path", imageUrl: "https://example.com/image.png", description: "A local draft." });
  assert.equal(result.writeEnabled, false); assert.equal(result.orderingVerified, false);
  assert.ok(result.warnings.some(warning => /No transaction is prepared/.test(warning)));
});

test("USDC parser preserves every raw unit beyond JavaScript safe integers", () => {
  assert.equal(parseArcCandidateUsdc("9007199254.740993"), 9007199254740993n);
  assert.equal(parseArcCandidateUsdc("0.000001"), 1n);
  assert.equal(parseArcCandidateUsdc("1.23456"), 1234560n);
  assert.equal(parseArcCandidateUsdc("0"), 0n);
  assert.equal(parseArcCandidateUsdc("10.000000"), 10000000n);
});

test("USDC parser accepts the uint256 edge and rejects its next unit", () => {
  const maximum = (1n << 256n) - 1n;
  assert.equal(parseArcCandidateUsdc(usdcText(maximum)), maximum);
  fails(() => parseArcCandidateUsdc(usdcText(maximum + 1n)), "amount", "AMOUNT_OUT_OF_RANGE");
  fails(() => parseArcCandidateUsdc("0", "initialFdvUsdc", false), "initialFdvUsdc");
});

test("malformed monetary input is rejected, never trimmed, rounded or rewritten", () => {
  for (const value of ["", "00", "01", "01.2", " 1", "1 ", "1.", ".1", "+1", "-1", "1,000", "1e6", "NaN", "Infinity", "1.0000001", "１", "9".repeat(100000), 1, 1n, null, {}, []]) {
    fails(() => parseArcCandidateUsdc(value), "amount");
  }
});

test("tax percentage conversion is exact at basis-point boundaries", () => {
  for (const [value, bps] of [["0", 0], ["0.00", 0], ["0.01", 1], ["1.23", 123], ["9.99", 999], ["10", 1000], ["10.00", 1000]]) {
    assert.equal(parseArcCandidateTaxPercent(value), bps);
  }
  const zeroTax = prepare({ buyTaxPercent: "0", sellTaxPercent: "0" });
  assert.equal(zeroTax.buyTaxBps, 0); assert.equal(zeroTax.sellTaxBps, 0);
});

test("tax percentages reject excess precision, non-text and values above ten", () => {
  for (const value of ["0.001", "10.01", "100", "00", "01", "1e1", " 1", "1 ", "+1", "-1", "1%", "1.", ".1", "Infinity", 1, 0, null]) fails(() => parseArcCandidateTaxPercent(value), "taxPercent", "INVALID_TAX");
  fails(() => prepare({ buyTaxPercent: "11" }), "buyTaxPercent");
  fails(() => prepare({ sellTaxPercent: "11" }), "sellTaxPercent");
});

test("identity limits use UTF-8 bytes rather than code units or character count", () => {
  assert.equal(prepare({ name: "a".repeat(64), symbol: "a".repeat(12) }).name.length, 64);
  assert.equal(prepare({ name: "é".repeat(32), symbol: "💎".repeat(3) }).symbol, "💎💎💎");
  fails(() => prepare({ name: "é".repeat(33) }), "name");
  fails(() => prepare({ name: "💎".repeat(17) }), "name");
  fails(() => prepare({ symbol: "é".repeat(7) }), "symbol");
});

test("invalid Unicode cannot be silently replaced before transaction encoding", () => {
  for (const value of ["\ud800", "\udfff", "a\ud800b", "\ud800\ud800"]) {
    fails(() => prepare({ name: value }), "name", "INVALID_UTF8");
    fails(() => prepare({ symbol: value }), "symbol", "INVALID_UTF8");
    fails(() => prepare({ description: value }), "description", "INVALID_UTF8");
  }
});

test("empty, ambiguous and control-bearing identities fail without silent normalization", () => {
  for (const value of ["", " ", " Arc", "Arc ", "A\u0000B", "A\nB", "A\u202eB", 123]) fails(() => prepare({ name: value }), "name");
  for (const value of ["A B", "A\tB", " ARC", "ARC "]) fails(() => prepare({ symbol: value }), "symbol");
  const result = prepare({ name: "منصة", symbol: "ق" });
  assert.equal(result.name, "منصة"); assert.equal(result.symbol, "ق");
  assert.equal(prepare({ symbol: "aRc" }).symbol, "aRc", "do not silently uppercase immutable identity");
});

test("description allows bounded Unicode and plain newlines but not unsafe controls", () => {
  assert.equal(prepare({ description: "💎".repeat(280) }).metadata.description.length, 560);
  assert.equal(prepare({ description: "First line\nSecond line" }).metadata.description, "First line\nSecond line");
  fails(() => prepare({ description: "💎".repeat(281) }), "description");
  fails(() => prepare({ description: "A\u0000B" }), "description");
  fails(() => prepare({ description: 1 }), "description");
});

test("optional URLs and metadata stay optional while HTTPS social URLs can reuse validation", () => {
  assert.deepEqual(prepare().metadata, { description: "", website: "", imageUrl: "" });
  assert.equal(validateArcCandidateUrl(undefined), ""); assert.equal(validateArcCandidateUrl(""), "");
  assert.equal(validateArcCandidateUrl("https://x.com/example", "social"), "https://x.com/example");
  assert.equal(validateArcCandidateUrl("https://t.me/example", "social"), "https://t.me/example");
});

test("URL credentials, including empty and encoded userinfo, are refused", () => {
  for (const value of ["https://user:password@example.com", "https://user@example.com", "https://@example.com", "https://%75ser@example.com", "https://:password@example.com"]) fails(() => validateArcCandidateUrl(value), "website", "INVALID_URL");
});

test("URL validation rejects non-HTTPS, local/IP targets and parser ambiguities", () => {
  for (const value of ["http://example.com", "javascript:alert(1)", "data:image/png;base64,AA", "ipfs://QmHash", "//example.com", "https://localhost", "https://sub.localhost", "https://example.local", "https://127.0.0.1", "https://2130706433", "https://0x7f000001", "https://[::1]", "https://[2606:4700:4700::1111]", "https://example.com.", "https://example..com", "https://-example.com", "https://example.com\\@evil.com", " https://example.com", "https://exa\nmple.com", "https://example.com/a b", 1, null]) fails(() => validateArcCandidateUrl(value), "website", "INVALID_URL");
});

test("URL length is bounded before and after percent encoding", () => {
  const prefix = "https://example.com/";
  assert.equal(validateArcCandidateUrl(prefix + "a".repeat(2048 - prefix.length)).length, 2048);
  fails(() => validateArcCandidateUrl(prefix + "a".repeat(2049 - prefix.length)), "website");
  fails(() => validateArcCandidateUrl(prefix + "💎".repeat(200)), "website", "INVALID_URL");
  fails(() => prepare({ imageUrl: "http://example.com/image.png" }), "imageUrl");
});

test("TickMath matches independently published canonical Solidity vectors", () => {
  // Pinned constants from v4-core/test/libraries/TickMath.t.sol, plus standard
  // zero/+1/-1 Q96 vectors. They are not generated by this implementation.
  const vectors = [
    [-887272, 4295128739n], [-887271, 4295343490n],
    [-1, 79224201403219477170569942574n], [0, Q96], [1, 79232123823359799118286999568n],
    [887271, 1461373636630004318706518188784493106690254656249n],
    [887272, 1461446703485210103287273052203988822378723970342n],
  ];
  for (const [tick, expected] of vectors) assert.equal(arcCandidateSqrtPriceAtTick(tick), expected);
  assert.equal(arcCandidateSqrtPriceAtTick(ARC_CANDIDATE_MIN_TICK), ARC_CANDIDATE_MIN_SQRT_PRICE);
  assert.equal(arcCandidateSqrtPriceAtTick(ARC_CANDIDATE_MAX_TICK), ARC_CANDIDATE_MAX_SQRT_PRICE);
});

test("TickMath also matches an independent rational-power integer-square-root oracle", () => {
  function floorSqrt(value) {
    if (value < 2n) return value;
    let current = value; let next = (current + 1n) / 2n;
    while (next < current) { current = next; next = (current + value / current) / 2n; }
    return current;
  }
  for (const tick of [-10000, -200, -7, -1, 0, 1, 7, 200, 10000]) {
    const exponent = BigInt(tick < 0 ? -tick : tick);
    const numerator = (tick < 0 ? 10000n : 10001n) ** exponent * Q192;
    const denominator = (tick < 0 ? 10001n : 10000n) ** exponent;
    const floor = floorSqrt(numerator / denominator);
    const expected = floor * floor * denominator === numerator ? floor : floor + 1n;
    assert.equal(arcCandidateSqrtPriceAtTick(tick), expected, `tick ${tick}`);
  }
});

test("TickMath rejects non-integers, coercions and out-of-range values", () => {
  for (const value of [-887273, 887273, 1.5, NaN, Infinity, "0", 1n, null]) fails(() => arcCandidateSqrtPriceAtTick(value), "tick", "INVALID_TICK");
});

test("default FDVs have stable aligned ticks and explicitly surfaced differences", () => {
  const normal = prepare(); const inverse = prepare({ tokenIsCurrency0: false });
  assert.equal(normal.startTick, -405400); assert.equal(normal.milestoneTick, -372000);
  assert.equal(inverse.startTick, 405400); assert.equal(inverse.milestoneTick, 372000);
  assert.equal(normal.actualInitialFdvUsdc, "2480.744058505208267124");
  assert.equal(normal.actualMilestoneFdvUsdc, "69992.741926002522623182");
  assert.match(normal.initialFdv.differenceUsdc, /^-19\.2559/);
  assert.match(normal.milestoneFdv.differenceUsdc, /^992\.7419/);
  assert.equal(normal.initialFdv.rounding, "down"); assert.equal(normal.milestoneFdv.rounding, "up");
  assert.ok(normal.warnings.some(value => /Initial FDV rounds down/.test(value)));
  assert.ok(normal.warnings.some(value => /Milestone FDV rounds up/.test(value)));
});

test("FDV units at tick zero are one billion tokens times the exact 18/6 scale", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0, initialFdvUsdc: "1000000000000000000000", milestoneFdvUsdc: "4000000000000000000000" });
    assert.equal(result.startTick, 0);
    assert.equal(result.actualInitialFdvUsdc, "1000000000000000000000");
    assert.deepEqual(result.initialFdv.exact, { numerator: "1000000000000000000000", denominator: "1" });
    assert.deepEqual(result.initialFdv.difference, { numerator: "0", denominator: "1" });
    assert.equal(result.initialFdv.actualDisplayTruncated, false);
    assert.equal(result.milestoneTick, tokenIsCurrency0 ? 14000 : -14000);
  }
});

test("rounding chooses adjacent conservative grid points for both orderings", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    for (const initial of ["0.000001", "1", "25", "2500", "2500.123456", "69000", "9007199254.740993", "1000000000000000000000"]) {
      const targetRaw = parseArcCandidateUsdc(initial);
      const result = prepare({ tokenIsCurrency0, initialFdvUsdc: initial, milestoneFdvUsdc: usdcText(targetRaw * 3n) });
      const target = { n: targetRaw, d: SCALE };
      const milestoneTarget = { n: targetRaw * 3n, d: SCALE };
      assert.ok(compare(ratio(result.initialFdv.exact), target) <= 0);
      assert.ok(compare(atTick(result.startTick + (tokenIsCurrency0 ? 200 : -200), tokenIsCurrency0), target) > 0);
      assert.ok(compare(ratio(result.milestoneFdv.exact), milestoneTarget) >= 0);
      assert.ok(compare(atTick(result.milestoneTick + (tokenIsCurrency0 ? -200 : 200), tokenIsCurrency0), milestoneTarget) < 0);
      assert.ok(result.startTick % 200 === 0); assert.ok(result.milestoneTick % 200 === 0);
    }
  }
});

test("rational FDV differences and formatted values retain exact provenance", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0 });
    for (const [preview, actualText] of [[result.initialFdv, result.actualInitialFdvUsdc], [result.milestoneFdv, result.actualMilestoneFdvUsdc]]) {
      const actual = ratio(preview.exact); const difference = ratio(preview.difference);
      const requestedRaw = parseArcCandidateUsdc(preview.requestedUsdc);
      assert.equal(difference.n * actual.d * SCALE, (actual.n * SCALE - requestedRaw * actual.d) * difference.d);
      const [whole, tail = ""] = actualText.split(".");
      const formatted = BigInt(whole) * 10n ** 18n + BigInt(tail.padEnd(18, "0"));
      assert.equal(formatted, actual.n * 10n ** 18n / actual.d);
      assert.equal(preview.actualDisplayTruncated, actual.n * 10n ** 18n % actual.d !== 0n);
    }
  }
});

test("close milestone requests remain strictly ahead instead of collapsing to initial tick", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0, milestoneFdvUsdc: "2500.000001" });
    assert.equal(result.milestoneTick - result.startTick, tokenIsCurrency0 ? 200 : -200);
  }
  for (const value of ["2500", "2499.999999", "0"]) fails(() => prepare({ milestoneFdvUsdc: value }), "milestoneFdvUsdc");
});

test("one-sided bounds and opening price limit match ArcMarket in both orderings", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0 }); const p = result.poolRange;
    const start = BigInt(p.startSqrtPriceX96); const limit = BigInt(p.openingPriceLimitX96);
    assert.equal(p.tickLower, tokenIsCurrency0 ? result.startTick : ARC_CANDIDATE_MIN_USABLE_TICK);
    assert.equal(p.tickUpper, tokenIsCurrency0 ? ARC_CANDIDATE_MAX_USABLE_TICK : result.startTick);
    assert.ok(result.milestoneTick > p.tickLower && result.milestoneTick < p.tickUpper);
    assert.ok(limit > arcCandidateSqrtPriceAtTick(p.tickLower) && limit < arcCandidateSqrtPriceAtTick(p.tickUpper));
    assert.equal(limit, tokenIsCurrency0 ? start * 2n : (start + 1n) / 2n);
    assert.ok(tokenIsCurrency0 ? limit * limit <= 4n * start * start : start * start <= 4n * limit * limit);
    if (!tokenIsCurrency0) {
      assert.equal(start % 2n, 1n, "fixture must exercise inverse-order round-up");
      assert.ok(start * start > 4n * (limit - 1n) * (limit - 1n));
    }
  }
});

test("seed liquidity preserves canonical operation ordering and positive int128 bounds", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0 });
    const lower = arcCandidateSqrtPriceAtTick(result.poolRange.tickLower);
    const upper = arcCandidateSqrtPriceAtTick(result.poolRange.tickUpper);
    const expected = tokenIsCurrency0 ? ARC_CANDIDATE_INITIAL_SUPPLY * (lower * upper / Q96) / (upper - lower) : ARC_CANDIDATE_INITIAL_SUPPLY * Q96 / (upper - lower);
    assert.equal(BigInt(result.poolRange.liquidity), expected);
    assert.ok(expected > 0n && expected <= MAX_INT128);
  }
  fails(() => prepare({ initialFdvUsdc: (10n ** 55n).toString(), milestoneFdvUsdc: (2n * 10n ** 55n).toString() }), "initialFdvUsdc", "INVALID_LIQUIDITY");
});

test("unusable FDV requests fail rather than clamping to a different market", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    fails(() => prepare({ tokenIsCurrency0, initialFdvUsdc: (10n ** 64n).toString(), milestoneFdvUsdc: (2n * 10n ** 64n).toString() }), "initialFdvUsdc", "FDV_OUT_OF_RANGE");
    fails(() => prepare({ tokenIsCurrency0, milestoneFdvUsdc: (10n ** 64n).toString() }), "milestoneFdvUsdc", "FDV_OUT_OF_RANGE");
  }
  fails(() => prepare({ initialFdvUsdc: "0" }), "initialFdvUsdc");
});

test("extreme initial prices reject insufficient room for the four-times ceiling", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    // Near the upper human-FDV limit, but still inside the grid. A tiny larger
    // milestone remains within range; the 4x opening move does not.
    const top = atTick(tokenIsCurrency0 ? 886000 : -886000, tokenIsCurrency0);
    const initialRaw = top.n * SCALE / top.d + 1n;
    fails(() => prepare({ tokenIsCurrency0, initialFdvUsdc: usdcText(initialRaw), milestoneFdvUsdc: usdcText(initialRaw + 1n) }), "initialFdvUsdc", "INVALID_OPENING_RANGE");
  }
});

test("opening buy amount enforces actual market int128 bound and fresh-quote warning", () => {
  assert.equal(prepare({ openingUsdc: usdcText(MAX_INT128) }).openingQuoteRaw, MAX_INT128.toString());
  fails(() => prepare({ openingUsdc: usdcText(MAX_INT128 + 1n) }), "openingUsdc", "AMOUNT_OUT_OF_RANGE");
  assert.ok(prepare().warnings.some(warning => /nonzero minimum net tokens/.test(warning)));
  assert.ok(!prepare({ openingUsdc: "0" }).warnings.some(warning => /nonzero minimum net tokens/.test(warning)));
});

test("ordering and draft shape must be explicit, not truthy coercions", () => {
  for (const value of [undefined, null, "true", "false", 1, 0]) fails(() => prepare({ tokenIsCurrency0: value }), "tokenIsCurrency0", "INVALID_ORDERING");
  for (const value of [null, undefined, "draft", []]) fails(() => prepareArcCandidateDraft(value), "draft", "INVALID_TYPE");
});

test("output is deterministic JSON-safe and never supplies a deployment or transaction", () => {
  const first = prepare(); const second = prepare();
  assert.deepEqual(first, second);
  const json = JSON.parse(JSON.stringify(first));
  assert.equal(json.writeEnabled, false); assert.equal(json.orderingVerified, false);
  for (const key of ["factory", "deployment", "transaction", "calldata", "privateKey", "wallet"]) assert.equal(key in json, false);
  assert.ok(json.warnings.some(warning => /nominal one-billion-token supply/.test(warning)));
  assert.ok(json.warnings.some(warning => /not withdrawable liquidity/.test(warning)));
});

test("preparation module stays pure and avoids floating-point monetary shortcuts", async () => {
  const source = await readFile(new URL("../lib/arcCandidatePreparation.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /process\.env|\bfetch\s*\(|\bwindow\b|localStorage|createWalletClient|writeContract|sendTransaction|signTransaction|Math\.(?:log|pow)|parseFloat|parseInt/);
  assert.doesNotMatch(source, /Number\((?:initial|milestone|opening|raw|amount|target)/);
});
