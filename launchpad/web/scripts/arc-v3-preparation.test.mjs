import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import ts from "typescript";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./arcCandidatePreparation" && context.parentURL?.endsWith("/arcV3Preparation.ts")) return nextResolve("./arcCandidatePreparation.ts", context);
  return nextResolve(specifier, context);
} });
const {
  prepareArcV3Draft, ArcV3DraftError, arcV3EncodeSqrtPrice, arcV3TickAtSqrtPrice, parseArcV3Seconds,
  ARC_V3_TOTAL_SUPPLY: SUPPLY, ARC_V3_MIN_START_CAP_RAW: MIN_CAP, ARC_V3_MAX_END_CAP_RAW: MAX_CAP,
} = await import("../lib/arcV3Preparation.ts");
const { arcCandidateSqrtPriceAtTick: sqrtAtTick } = await import("../lib/arcCandidatePreparation.ts");
const Q96 = 1n << 96n; const Q192 = 1n << 192n; const SCALE = 1_000_000n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MIN_SQRT = 4295128739n; const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;
const draft = (overrides = {}) => ({ name: "Arc V3", symbol: "AV3", startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40",
  creatorTaxPercent: "2", launchTaxPercent: "30", launchTaxDurationSeconds: "604800", lpMode: "lock", lockDurationSeconds: "7776000", tokenIsCurrency0: true, ...overrides });
const prepare = (overrides = {}, options) => prepareArcV3Draft(draft(overrides), options);
const fails = (fn, field, code) => assert.throws(fn, error => error instanceof ArcV3DraftError && (!field || error.field === field) && (!code || error.code === code) && error.message.length > 10);
const usdc = (raw) => `${raw / SCALE}.${(raw % SCALE).toString().padStart(6, "0")}`;

// Independent floor-root oracle: interval bisection, not the module's Newton root.
function rootOracle(value) {
  let lo = 0n; let hi = value + 1n;
  while (hi - lo > 1n) { const mid = (hi + lo) >> 1n; if (mid * mid <= value) lo = mid; else hi = mid; }
  return lo;
}
// Source algorithm from local V3 TickMath.getTickAtSqrtRatio, independent of the
// implementation's tick binary search. Log arithmetic is fixed-point BigInt.
function tickOracle(sqrt) {
  const ratio = sqrt << 32n;
  const msb = BigInt(ratio.toString(2).length - 1);
  let r = msb >= 128n ? ratio >> (msb - 127n) : ratio << (127n - msb);
  let log2 = (msb - 128n) << 64n;
  for (let bit = 63n; bit >= 50n; bit--) {
    r = r * r >> 127n;
    const f = r >> 128n;
    log2 |= f << bit;
    if (bit !== 50n) r >>= f;
  }
  const log10001 = log2 * 255738958999603826347141n;
  const low = Number((log10001 - 3402992956809132418596140100660247210n) >> 128n);
  const high = Number((log10001 + 291339464771989622907027621153398088495n) >> 128n);
  return low === high ? low : sqrtAtTick(high) <= sqrt ? high : low;
}
function rangeOracle(start, end, token0, spacing) {
  const raw = (cap) => rootOracle(token0 ? cap * Q192 / SUPPLY : SUPPLY * Q192 / cap);
  const rawStart = raw(start); const rawEnd = raw(end);
  const startTick = tickOracle(rawStart); const endTick = tickOracle(rawEnd);
  const down = (tick) => { const t = BigInt(tick); const s = BigInt(spacing); return Number(t - ((t % s + s) % s)); };
  const up = (tick) => { const floor = down(tick); return floor === tick ? floor : floor + spacing; };
  return { rawStart, rawEnd, rawStartTick: startTick, rawEndTick: endTick,
    lower: down(token0 ? startTick : endTick), upper: up(token0 ? endTick : startTick) };
}

test("V3 params and USDC6 base units match launcher fields without a V4 shape", () => {
  const result = prepare();
  assert.deepEqual(result.params, { name: "Arc V3", symbol: "AV3", metadataURI: "", taxBps: 200, launchTaxBps: 3000, launchTaxDuration: "604800", lpMode: 0, lockDuration: "7776000", startMarketCapUsdc: "3000000000", endMarketCapUsdc: "69000000000" });
  assert.equal(result.initialBuyUsdcRaw, "40000000"); assert.equal(result.quoteDecimals, 6);
  assert.equal(result.nativeDepositEnabled, false); assert.equal(result.rangeKind, "bounded-end-cap");
  assert.equal(result.feeTier, 10000); assert.equal(result.tickSpacing, 200);
  for (const key of ["milestoneTick", "openingPriceLimitX96", "buyTaxBps", "sellTaxBps", "address", "calldata"]) assert.equal(Object.hasOwn(result, key), false);
});

test("default forward and inverse ranges have fixed source-math vectors", () => {
  const forward = prepare(); const inverse = prepare({ tokenIsCurrency0: false });
  assert.deepEqual([forward.tickLower, forward.tickUpper, forward.rawStartTick, forward.rawEndTick], [-403600, -372000, -403500, -372143]);
  assert.deepEqual([inverse.tickLower, inverse.tickUpper, inverse.rawStartTick, inverse.rawEndTick], [372000, 403600, 403499, 372142]);
  assert.equal(forward.rawStartSqrtPriceX96, "137227202865029797602");
  assert.equal(forward.rawEndSqrtPriceX96, "658118545356139445650");
  assert.equal(inverse.rawStartSqrtPriceX96, "45742400955009932534161870629490520388");
  assert.equal(inverse.rawEndSqrtPriceX96, "9537949932697673125376247512121628427");
  assert.equal(forward.liquidity, "2170452602106403606"); assert.equal(inverse.liquidity, "2170452602107186266");
  assert.equal(forward.actualStartMarketCapUsdc, "2969.963132297088742454");
  assert.equal(inverse.actualStartMarketCapUsdc, "2969.963132297088742449");
});

test("both currency orders match independent root and source-log tick oracles", () => {
  for (const tokenIsCurrency0 of [true, false]) for (const [start, end] of [[100000000n, 100000001n], [3000000000n, 69000000000n], [MAX_CAP - 1n, MAX_CAP], [MIN_CAP, MAX_CAP]]) {
    for (const tickSpacing of [1, 10, 60, 200]) {
      const oracle = rangeOracle(start, end, tokenIsCurrency0, tickSpacing);
      const call = () => prepare({ tokenIsCurrency0, startMarketCapUsdc: usdc(start), endMarketCapUsdc: usdc(end) }, { tickSpacing });
      if (oracle.lower >= oracle.upper) { fails(call, "endMarketCapUsdc", "BAD_ALIGNED_RANGE"); continue; }
      const result = call();
      assert.equal(result.rawStartSqrtPriceX96, oracle.rawStart.toString()); assert.equal(result.rawEndSqrtPriceX96, oracle.rawEnd.toString());
      assert.equal(result.rawStartTick, oracle.rawStartTick); assert.equal(result.rawEndTick, oracle.rawEndTick);
      assert.equal(result.tickLower, oracle.lower); assert.equal(result.tickUpper, oracle.upper);
    }
  }
});

test("deterministic cap samples preserve exact source ordering without logarithmic money math", () => {
  let seed = 123456789n;
  for (let i = 0; i < 64; i++) {
    seed = (seed * 6364136223846793005n + 1n) & ((1n << 64n) - 1n);
    const start = MIN_CAP + seed % (MAX_CAP - MIN_CAP - 1n);
    const end = start + 1n + seed % (MAX_CAP - start);
    for (const tokenIsCurrency0 of [true, false]) {
      const oracle = rangeOracle(start, end, tokenIsCurrency0, 200);
      const result = prepare({ tokenIsCurrency0, startMarketCapUsdc: usdc(start), endMarketCapUsdc: usdc(end) });
      assert.deepEqual([result.tickLower, result.tickUpper], [oracle.lower, oracle.upper]);
    }
  }
});

test("canonical V3 sqrt-ratio boundaries and exact tick vectors are preserved", () => {
  for (const [tick, sqrt] of [[-887272, MIN_SQRT], [-1, 79224201403219477170569942574n], [0, Q96], [1, 79232123823359799118286999568n], [887271, 1461373636630004318706518188784493106690254656249n]]) {
    assert.equal(arcV3TickAtSqrtPrice(sqrt), tick);
    assert.equal(tickOracle(sqrt), tick);
    assert.equal(sqrtAtTick(tick), sqrt);
  }
  assert.equal(arcV3TickAtSqrtPrice(MAX_SQRT - 1n), 887271);
  for (const sqrt of [MIN_SQRT - 1n, MAX_SQRT, 0n, -1n, 1, "79228162514264337593543950336", null]) fails(() => arcV3TickAtSqrtPrice(sqrt), "range", "BAD_SQRT_PRICE");
});

test("tick inversion floors immediately below every sampled exact tick boundary", () => {
  for (const tick of [-800000, -403600, -372000, -200, 0, 200, 372000, 403600, 800000]) {
    const at = sqrtAtTick(tick);
    assert.equal(arcV3TickAtSqrtPrice(at), tick);
    assert.equal(arcV3TickAtSqrtPrice(at - 1n), tick - 1);
    assert.equal(arcV3TickAtSqrtPrice(sqrtAtTick(tick + 1) - 1n), tick);
  }
});

test("price encoding floors the scaled ratio and its root, never ceils", () => {
  for (const [reserve1, reserve0] of [[1n, 1n], [2n, 1n], [1n, 2n], [3000000000n, SUPPLY], [SUPPLY, 3000000000n]]) {
    const scaled = reserve1 * Q192 / reserve0;
    const result = arcV3EncodeSqrtPrice(reserve1, reserve0);
    assert.equal(result, rootOracle(scaled));
    assert.ok(result * result <= scaled); assert.ok((result + 1n) * (result + 1n) > scaled);
  }
  assert.equal(arcV3EncodeSqrtPrice(1n, 1n), Q96);
});

test("source fallback branch is reproduced exactly rather than silently improved", () => {
  const reserve1 = (1n << 100n) + 12345n; const reserve0 = 200n;
  assert.ok(reserve1 > (reserve0 << 64n));
  const expected = rootOracle(reserve1) * Q96 / rootOracle(reserve0);
  assert.equal(arcV3EncodeSqrtPrice(reserve1, reserve0), expected);
  assert.notEqual(expected, rootOracle(reserve1 * Q192 / reserve0), "source fallback has different floors");
  assert.equal(arcV3EncodeSqrtPrice(MAX_UINT256, MAX_UINT256), Q96);
});

test("every contract-valid cap uses the higher-precision encoding branch in both orders", () => {
  for (const cap of [MIN_CAP, 3000000000n, MAX_CAP]) for (const [a, b] of [[cap, SUPPLY], [SUPPLY, cap]]) {
    assert.ok(b <= (MAX_UINT256 >> 64n)); assert.ok(a <= (b << 64n));
    assert.equal(arcV3EncodeSqrtPrice(a, b), rootOracle(a * Q192 / b));
  }
});

test("price encoder refuses zero, coercion, uint256 overflow and unusable prices", () => {
  for (const value of [0n, -1n, MAX_UINT256 + 1n, 1, "1", null]) {
    fails(() => arcV3EncodeSqrtPrice(value, 1n), "range", "BAD_RESERVES");
    fails(() => arcV3EncodeSqrtPrice(1n, value), "range", "BAD_RESERVES");
  }
  fails(() => arcV3EncodeSqrtPrice(1n, MAX_UINT256), "range", "BAD_SQRT_PRICE");
  fails(() => arcV3EncodeSqrtPrice(MAX_UINT256, 1n), "range", "BAD_SQRT_PRICE");
});

test("token0 end-cap can round below request when floor tick already lies on grid", () => {
  const boundary = sqrtAtTick(-372000);
  const rawBoundary = boundary * boundary * SUPPLY / Q192;
  const requestedRaw = rawBoundary + 1n;
  const result = prepare({ endMarketCapUsdc: usdc(requestedRaw) });
  assert.equal(result.rawEndTick, -372000); assert.equal(result.endTick, -372000);
  assert.ok(BigInt(result.endMarketCap.difference.numerator) < 0n);
  assert.ok(result.endMarketCap.differenceUsdc.startsWith("-"));
});

test("inverse starting cap can round above request at an already aligned floor tick", () => {
  const boundary = sqrtAtTick(403600);
  const requestedRaw = Q192 * SUPPLY / (boundary * boundary);
  const result = prepare({ tokenIsCurrency0: false, startMarketCapUsdc: usdc(requestedRaw) });
  assert.equal(result.rawStartTick, 403600); assert.equal(result.startTick, 403600);
  assert.ok(BigInt(result.startMarketCap.difference.numerator) > 0n);
});

test("inverse ending cap preserves alignDown and positive end difference", () => {
  const boundary = sqrtAtTick(372000);
  const requestedRaw = Q192 * SUPPLY / (boundary * boundary);
  const result = prepare({ tokenIsCurrency0: false, endMarketCapUsdc: usdc(requestedRaw) });
  assert.equal(result.rawEndTick, 372000); assert.equal(result.endTick, 372000);
  assert.ok(BigInt(result.endMarketCap.difference.numerator) > 0n);
});

test("close caps that collapse at source alignment fail instead of widening the range", () => {
  const boundary = sqrtAtTick(-403600);
  const lowerRaw = boundary * boundary * SUPPLY / Q192 + 1n;
  fails(() => prepare({ startMarketCapUsdc: usdc(lowerRaw), endMarketCapUsdc: usdc(lowerRaw + 1n) }), "endMarketCapUsdc", "BAD_ALIGNED_RANGE");
  for (const tokenIsCurrency0 of [true, false]) fails(() => prepare({ tokenIsCurrency0, endMarketCapUsdc: "3000.000001" }, { tickSpacing: 1 }), "endMarketCapUsdc", "BAD_ALIGNED_RANGE");
});

test("liquidity matches canonical V3 nested floors and stays in uint128", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0 });
    const lower = sqrtAtTick(result.tickLower); const upper = sqrtAtTick(result.tickUpper);
    const expected = tokenIsCurrency0 ? SUPPLY * (lower * upper / Q96) / (upper - lower) : SUPPLY * Q96 / (upper - lower);
    assert.equal(result.liquidity, expected.toString()); assert.ok(expected > 0n && expected < (1n << 128n));
    assert.equal(result.startSqrtPriceX96, (tokenIsCurrency0 ? lower : upper).toString());
    assert.equal(result.endSqrtPriceX96, (tokenIsCurrency0 ? upper : lower).toString());
  }
});

test("actual market caps and signed differences include exact rational provenance", () => {
  for (const tokenIsCurrency0 of [true, false]) {
    const result = prepare({ tokenIsCurrency0 });
    for (const [cap, raw] of [[result.startMarketCap, 3000000000n], [result.endMarketCap, 69000000000n]]) {
      const n = BigInt(cap.exact.numerator); const d = BigInt(cap.exact.denominator);
      const diffN = BigInt(cap.difference.numerator); const diffD = BigInt(cap.difference.denominator);
      assert.equal(diffN * d * SCALE, (n * SCALE - raw * d) * diffD);
      assert.equal(cap.actualDisplayTruncated, n * 10n ** 18n % d !== 0n);
    }
  }
});

test("start/end contract bounds are enforced without clamping requested values", () => {
  prepare({ startMarketCapUsdc: "100", endMarketCapUsdc: "10000000000" });
  for (const value of ["0", "99.999999"]) fails(() => prepare({ startMarketCapUsdc: value }), "startMarketCapUsdc");
  for (const value of ["3000", "2999.999999", "10000000000.000001"]) fails(() => prepare({ endMarketCapUsdc: value }), "endMarketCapUsdc");
  fails(() => prepare({ startMarketCapUsdc: "10000000000", endMarketCapUsdc: "10000000000" }), "endMarketCapUsdc");
});

test("USDC amounts reject signs, exponents, whitespace, coercion and excess precision", () => {
  for (const field of ["startMarketCapUsdc", "endMarketCapUsdc", "initialBuyUsdc"]) {
    for (const value of ["", " 3000", "3000 ", "03", "+3", "-1", "3e3", "1,000", "1.0000001", "1.", ".1", 3000, 1n, null, [], {}]) fails(() => prepare({ [field]: value }), field);
  }
});

test("opening raw amount is exact uint256 input, explicitly not a live spending quote", () => {
  assert.equal(prepare({ initialBuyUsdc: "9007199254.740993" }).initialBuyUsdcRaw, "9007199254740993");
  assert.equal(prepare({ initialBuyUsdc: usdc(MAX_UINT256) }).initialBuyUsdcRaw, MAX_UINT256.toString());
  fails(() => prepare({ initialBuyUsdc: usdc(MAX_UINT256 + 1n) }), "initialBuyUsdc");
  assert.ok(prepare().warnings.some(value => /arithmetic limits, full-fill capacity/.test(value)));
  assert.equal(prepare({ initialBuyUsdc: "0" }).initialBuyUsdcRaw, "0");
});

test("creator and elevated launch tax use their distinct 2% and 30% caps", () => {
  for (const [value, bps] of [["0", 0], ["0.01", 1], ["1.25", 125], ["2.00", 200]]) assert.equal(prepare({ creatorTaxPercent: value }).params.taxBps, bps);
  for (const [value, bps] of [["2.01", 201], ["10", 1000], ["29.99", 2999], ["30.00", 3000]]) assert.equal(prepare({ launchTaxPercent: value }).params.launchTaxBps, bps);
  fails(() => prepare({ creatorTaxPercent: "2.01" }), "creatorTaxPercent");
  fails(() => prepare({ launchTaxPercent: "30.01" }), "launchTaxPercent");
});

test("tax text cannot be coerced, rounded or interpreted as formatted percent", () => {
  for (const field of ["creatorTaxPercent", "launchTaxPercent"]) for (const value of ["01", "1.001", " 1", "1 ", "1%", "+1", "-1", "1e1", 1, null, [], {}]) fails(() => prepare({ [field]: value }), field, "INVALID_TAX");
});

test("nonzero launch tax cannot fall below creator tax; zero means no premium", () => {
  fails(() => prepare({ creatorTaxPercent: "2", launchTaxPercent: "1", launchTaxDurationSeconds: "0" }), "launchTaxPercent", "BAD_TAX_PAIRING");
  const result = prepare({ creatorTaxPercent: "2", launchTaxPercent: "0", launchTaxDurationSeconds: "0" });
  assert.equal(result.params.taxBps, 200); assert.equal(result.params.launchTaxBps, 0);
  prepare({ creatorTaxPercent: "0", launchTaxPercent: "0", launchTaxDurationSeconds: "0" });
});

test("positive duration iff elevated tax, with inclusive seven-day time-axis maximum", () => {
  prepare({ launchTaxDurationSeconds: "1" }); prepare({ launchTaxDurationSeconds: "604800" });
  fails(() => prepare({ launchTaxDurationSeconds: "0" }), "launchTaxDurationSeconds", "BAD_TAX_PAIRING");
  fails(() => prepare({ launchTaxDurationSeconds: "604801" }), "launchTaxDurationSeconds", "BAD_TAX_DURATION");
  fails(() => prepare({ launchTaxPercent: "2", launchTaxDurationSeconds: "1" }), "launchTaxDurationSeconds", "BAD_TAX_PAIRING");
  prepare({ launchTaxPercent: "2", launchTaxDurationSeconds: "0" });
});

test("duration parser requires uint32 decimal integer strings without coercion", () => {
  assert.equal(parseArcV3Seconds("0"), 0n); assert.equal(parseArcV3Seconds("4294967295"), 4294967295n);
  for (const value of ["", "00", "01", "1.0", "1e3", " 1", "1 ", "+1", "-1", "4294967296", "9".repeat(1000), 1, 1n, null, [], {}]) fails(() => parseArcV3Seconds(value), "seconds", "INVALID_DURATION");
});

test("lock mode keeps raw duration while exposing the contract's ninety-day floor", () => {
  for (const value of ["0", "1", "7775999"]) {
    const result = prepare({ lockDurationSeconds: value });
    assert.equal(result.params.lpMode, 0); assert.equal(result.params.lockDuration, value);
    assert.equal(result.effectiveLockDurationSeconds, "7776000");
    assert.ok(result.warnings.some(warning => /raw parameters are unchanged/.test(warning)));
  }
  for (const value of ["7776000", "7776001", "4294967295"]) {
    const result = prepare({ lockDurationSeconds: value });
    assert.equal(result.params.lockDuration, value); assert.equal(result.effectiveLockDurationSeconds, value);
  }
});

test("burn enum equals one and ignores only valid raw lock duration", () => {
  const result = prepare({ lpMode: "burn", lockDurationSeconds: "4294967295" });
  assert.equal(result.params.lpMode, 1); assert.equal(result.params.lockDuration, "4294967295");
  assert.equal(result.effectiveLockDurationSeconds, "0"); assert.ok(result.warnings.some(value => /position fees inaccessible/.test(value)));
  fails(() => prepare({ lpMode: "burn", lockDurationSeconds: "4294967296" }), "lockDurationSeconds");
  for (const value of ["LOCK", "Burn", "permanent", "", 0, 1, null, [], {}]) fails(() => prepare({ lpMode: value }), "lpMode", "INVALID_LP_MODE");
});

test("token identity uses safe UTF-8 byte limits, not silent text normalization", () => {
  assert.equal(prepare({ name: "é".repeat(32), symbol: "💎💎💎" }).params.symbol, "💎💎💎");
  assert.equal(prepare({ name: "منصة", symbol: "aRc" }).params.symbol, "aRc");
  for (const [field, value] of [["name", ""], ["name", "a".repeat(65)], ["name", "é".repeat(33)], ["name", "\ud800"], ["name", "A\u0000B"], ["name", "A\u202eB"], ["name", " Name"], ["symbol", "A B"], ["symbol", "💎".repeat(4)]]) fails(() => prepare({ [field]: value }), field);
});

test("optional metadata URI follows safe HTTPS policy without upload or fetch", () => {
  assert.equal(prepare().params.metadataURI, ""); assert.equal(prepare({ metadataURI: "" }).params.metadataURI, "");
  assert.equal(prepare({ metadataURI: "HTTPS://EXAMPLE.COM/token.json" }).params.metadataURI, "https://example.com/token.json");
  for (const value of ["http://example.com", "ipfs://cid", "https://user:secret@example.com", "https://127.0.0.1", "https://example.com/" + "a".repeat(2048), "javascript:alert(1)", 1, null]) fails(() => prepare({ metadataURI: value }), "metadataURI");
});

test("factory spacing and token ordering remain explicit unverified assumptions", () => {
  assert.equal(prepare().tickSpacingVerified, false); assert.equal(prepare({}, { tickSpacing: 60 }).tickSpacing, 60);
  for (const tickSpacing of [0, -1, 1.5, 8388608, NaN, Infinity, "200", null]) fails(() => prepare({}, { tickSpacing }), "tickSpacing", "INVALID_SPACING");
  fails(() => prepare({}, { tickSpacing: 8388607 }), "endMarketCapUsdc", "BAD_ALIGNED_RANGE");
  for (const tokenIsCurrency0 of [0, 1, "true", "false", null]) fails(() => prepare({ tokenIsCurrency0 }), "tokenIsCurrency0");
  for (const value of [null, [], "200"]) fails(() => prepare({}, value), "tickSpacing");
});

test("warnings distinguish source tax decay, route dependency and full-fill V3 semantics", () => {
  const warnings = prepare().warnings.join("\n");
  assert.match(warnings, /time duration alone does not guarantee its expiry/);
  assert.match(warnings, /2%-of-supply buy-volume window/);
  assert.match(warnings, /sell levy depends on using the launch router/);
  assert.match(warnings, /V3 partial fills revert/);
  assert.match(warnings, /no V4-style opening-price ceiling or refund is promised/);
  assert.match(warnings, /end cap is not a V4 milestone/);
  assert.match(warnings, /principal becomes withdrawable/);
});

test("output is JSON-safe and deterministic, never an executable transaction", () => {
  const result = prepare();
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result); assert.deepEqual(prepare(), result);
  assert.equal(result.writeEnabled, false); assert.equal(result.orderingVerified, false);
  assert.equal(result.tickSpacingVerified, false); assert.equal(result.nativeDepositEnabled, false);
  assert.doesNotMatch(JSON.stringify(result), /0x[0-9a-fA-F]{40}|privateKey|calldata|unlockTime/);
  for (const value of [null, undefined, [], 1]) fails(() => prepareArcV3Draft(value), "draft");
});

test("implementation stays pure and reuses only semantics-compatible shared helpers", async () => {
  const source = await readFile(new URL("../lib/arcV3Preparation.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("arcV3Preparation.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const forbidden = new Set(["localStorage", "sessionStorage", "fetch", "XMLHttpRequest", "window", "document", "indexedDB", "eval", "globalThis", "prepareArcCandidateDraft", "parseFloat"]);
  function visit(node) { if (ts.isIdentifier(node)) assert.equal(forbidden.has(node.text), false, node.text); ts.forEachChild(node, visit); }
  visit(ast);
  assert.doesNotMatch(source, /Math\.(?:log|log2|log10|pow|sqrt)|process\.env|Number\((?:startCap|endCap|initialBuy)/);
  const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(value => value[1]);
  assert.deepEqual(imports, ["./arcCandidatePreparation"]);
});

test("source guards and reused canonical tick constants remain compatible", async () => {
  const launcher = await readFile(new URL("../../contracts/src/arc/ArcV3Launcher.sol", import.meta.url), "utf8");
  const library = await readFile(new URL("../../contracts/src/libraries/TickMath.sol", import.meta.url), "utf8");
  const reused = await readFile(new URL("../lib/arcCandidatePreparation.ts", import.meta.url), "utf8");
  for (const pattern of [/MIN_START_CAP_USDC\s*=\s*100e6/, /MAX_END_CAP_USDC\s*=\s*10_000_000_000e6/, /MIN_LOCK\s*=\s*90 days/, /MAX_TAX_BPS\s*=\s*200/, /MAX_LAUNCH_TAX_BPS\s*=\s*3_000/, /MAX_LAUNCH_TAX_DURATION\s*=\s*7 days/]) assert.match(launcher, pattern);
  for (const factor of [...reused.matchAll(/\b(0x[0-9a-f]{20,})n/g)].map(value => value[1])) assert.ok(library.includes(factor), `V3 missing reused canonical constant ${factor}`);
  assert.match(launcher, /Math\.sqrt\(Math\.mulDiv\(reserve1, 1 << 192, reserve0\)\)/);
  assert.match(launcher, /tickUpper = _alignUp\(endTick, spacing\)/);
  assert.match(launcher, /tickUpper = _alignUp\(startTick, spacing\)/);
});
