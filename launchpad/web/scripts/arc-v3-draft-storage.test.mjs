import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./arcV3Preparation" && context.parentURL?.endsWith("/arcV3DraftStorage.ts")) return nextResolve("./arcV3Preparation.ts", context);
  if (specifier === "./arcCandidatePreparation" && context.parentURL?.endsWith("/arcV3Preparation.ts")) return nextResolve("./arcCandidatePreparation.ts", context);
  return nextResolve(specifier, context);
} });
const { ARC_V3_DRAFT_STORAGE_KEY, loadArcV3Draft: load, serializeArcV3Draft: serialize } = await import("../lib/arcV3DraftStorage.ts");
const { prepareArcV3Draft } = await import("../lib/arcV3Preparation.ts");
const input = (overrides = {}) => ({ name: "Arc V3", symbol: "vThree", metadataURI: "", startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40", creatorTaxPercent: "2", launchTaxPercent: "30", launchTaxDurationSeconds: "300", lpMode: "lock", lockDurationSeconds: "0", tokenIsCurrency0: true, ...overrides });
const doc = (overrides = {}) => ({ schemaVersion: 1, kind: "arc-v3-draft", chainId: 5042, input: input(), ...overrides });
const restore = value => load(JSON.stringify(value));

test("V3 roundtrip preserves exact reviewed fields and recomputes the range", () => {
  const source = input(); const result = load(serialize(source));
  assert.deepEqual(result.input, source); assert.deepEqual(result.prepared, prepareArcV3Draft(source));
  assert.equal(serialize(result.input), serialize(source)); assert.notEqual(result.input, source);
  assert.equal(result.prepared.params.symbol, "vThree");
  assert.equal(result.prepared.params.lockDuration, "0");
  assert.equal(result.prepared.effectiveLockDurationSeconds, "7776000");
});
test("V3 storage and document kinds are isolated from V4", () => {
  assert.equal(ARC_V3_DRAFT_STORAGE_KEY, "0xvault.arc-v3-draft.v1");
  for (const kind of ["arc-v4-candidate-draft", "arc-v3-mainnet", "arc-v3-draft ", undefined, null, 3]) assert.throws(() => restore(doc({ kind })));
});
test("V3 exports contain no deployment, activation or address verification", () => {
  const result = restore(doc({ writeEnabled: true, orderingVerified: true, tickSpacingVerified: true, deployment: "0x123", auditApproved: true, prepared: { writeEnabled: true, startTick: 0 }, remaining: [] }));
  for (const key of ["writeEnabled", "orderingVerified", "tickSpacingVerified"]) assert.equal(result[key], false);
  assert.equal(result.deployment, null); assert.equal(Object.hasOwn(result, "auditApproved"), false);
  assert.equal(result.prepared.writeEnabled, false); assert.equal(result.prepared.tickSpacingVerified, false);
  assert.deepEqual(result.prepared, prepareArcV3Draft(input())); assert.equal(result.remaining.length, 4);
});
test("stored calculations and unknown input fields never influence a restored V3 draft", () => {
  const result = restore(doc({ prepared: null, input: input({ address: "0x123", pool: "0x456", tickSpacing: 1, writeEnabled: true }) }));
  assert.deepEqual(result.input, input()); assert.equal(result.prepared.tickSpacing, 200);
  assert.throws(() => restore(doc({ input: input({ initialBuyUsdc: "0.0000001" }), prepared: prepareArcV3Draft(input()) })));
});
test("strict schema and chain identifiers do not coerce", () => {
  for (const schemaVersion of [undefined, null, "1", 0, 2, true, [], {}]) assert.throws(() => restore(doc({ schemaVersion })));
  for (const chainId of [undefined, null, "5042", 1, 5042002, 31337, true, [], {}]) assert.throws(() => restore(doc({ chainId })));
});
test("every required V3 text field rejects coerced and absent values", () => {
  for (const key of ["name", "symbol", "startMarketCapUsdc", "endMarketCapUsdc", "initialBuyUsdc", "creatorTaxPercent", "launchTaxPercent", "launchTaxDurationSeconds", "lockDurationSeconds"]) {
    for (const value of [undefined, null, 1, false, [], {}]) assert.throws(() => restore(doc({ input: input({ [key]: value }) })), `${key}: ${String(value)}`);
  }
});
test("both currency orders and LP modes roundtrip without reinterpretation", () => {
  for (const tokenIsCurrency0 of [true, false]) for (const lpMode of ["lock", "burn"]) {
    const result = load(serialize(input({ tokenIsCurrency0, lpMode })));
    assert.equal(result.input.tokenIsCurrency0, tokenIsCurrency0); assert.equal(result.input.lpMode, lpMode);
    assert.equal(result.prepared.params.lpMode, lpMode === "lock" ? 0 : 1);
    assert.equal(result.prepared.effectiveLockDurationSeconds, lpMode === "lock" ? "7776000" : "0");
  }
});
test("ordering and LP mode must have exact types", () => {
  for (const tokenIsCurrency0 of [undefined, null, 0, 1, "false", "true", [], {}]) assert.throws(() => restore(doc({ input: input({ tokenIsCurrency0 }) })));
  for (const lpMode of [undefined, null, 0, 1, "LOCK", "burn ", false, [], {}]) assert.throws(() => restore(doc({ input: input({ lpMode }) })));
});
test("only absent metadata defaults to empty; malformed metadata is rejected", () => {
  assert.equal(JSON.parse(serialize(input({ metadataURI: undefined }))).input.metadataURI, "");
  for (const metadataURI of [null, 123, false, [], {}, "http://example.com", "javascript:alert(1)", "https://user:password@example.com"]) assert.throws(() => serialize(input({ metadataURI })));
  const metadataURI = "https://example.com/token.json";
  assert.equal(load(serialize(input({ metadataURI }))).input.metadataURI, metadataURI);
});
test("non-object roots and inputs are rejected", () => {
  for (const value of [null, false, 1, "draft", [], [doc()]]) assert.throws(() => restore(value));
  for (const value of [null, false, 1, "draft", [], [input()]]) assert.throws(() => restore(doc({ input: value })));
  assert.throws(() => serialize(Object.create(input())));
});
test("prototype-shaped keys cannot inject policy or alter object prototypes", () => {
  const raw = JSON.stringify(doc()).replace('"schemaVersion":1', '"__proto__":{"v3polluted":true},"schemaVersion":1').replace('"name":"Arc V3"', '"__proto__":{"writeEnabled":true},"name":"Arc V3"');
  const result = load(raw); assert.equal({}.v3polluted, undefined); assert.equal(Object.hasOwn(result.input, "__proto__"), false);
  assert.equal(Object.getPrototypeOf(result.input), Object.prototype); assert.deepEqual(result.input, input());
  assert.deepEqual(JSON.parse(serialize(Object.assign(Object.create(null), input()))).input, input());
});
test("known accessors are rejected without invocation; unknown accessors/toJSON are ignored", () => {
  let calls = 0; const source = input();
  Object.defineProperty(source, "name", { get() { calls++; throw new Error("must not invoke"); } });
  assert.throws(() => serialize(source)); assert.equal(calls, 0);
  const other = input(); other.toJSON = () => { calls++; throw new Error("must not invoke"); }; other.loop = other;
  Object.defineProperty(other, "release", { get() { calls++; throw new Error("must not invoke"); } });
  assert.deepEqual(JSON.parse(serialize(other)).input, input()); assert.equal(calls, 0);
});
test("UTF-8 byte limits and malformed JSON are rejected before restoration", () => {
  for (const value of [undefined, null, 1, {}, "", "{", "[]", " ".repeat(40_001)]) assert.throws(() => load(value));
  const raw = JSON.stringify(doc({ ignored: "界".repeat(15_000) }));
  assert.ok(raw.length < 40_000); assert.ok(new TextEncoder().encode(raw).length > 40_000); assert.throws(() => load(raw));
});
