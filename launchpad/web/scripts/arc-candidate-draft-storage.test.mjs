import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import ts from "typescript";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./arcCandidatePreparation" && context.parentURL?.endsWith("/arcCandidateDraftStorage.ts")) {
    return nextResolve("./arcCandidatePreparation.ts", context);
  }
  return nextResolve(specifier, context);
} });
const {
  ARC_CANDIDATE_DRAFT_MAX_BYTES: MAX_BYTES,
  ArcCandidateDraftStorageError,
  loadArcCandidateDraft: load,
  serializeArcCandidateDraft: serialize,
} = await import("../lib/arcCandidateDraftStorage.ts");
const { ArcCandidateDraftError, prepareArcCandidateDraft } = await import("../lib/arcCandidatePreparation.ts");

const input = (overrides = {}) => ({
  name: "Arc Draft", symbol: "DRFT", initialFdvUsdc: "3000", milestoneFdvUsdc: "69000",
  openingUsdc: "40", buyTaxPercent: "1.25", sellTaxPercent: "0", tokenIsCurrency0: true,
  description: "A draft only.", website: "https://example.com", imageUrl: "", ...overrides,
});
const document = (overrides = {}) => ({ schemaVersion: 1, kind: "arc-v4-candidate-draft", chainId: 5042, input: input(), ...overrides });
const loadObject = (value) => load(JSON.stringify(value));
const storageFails = (fn, code) => assert.throws(fn, error => error instanceof ArcCandidateDraftStorageError && (!code || error.code === code) && error.message.length > 10);
const validationFails = (fn, field) => assert.throws(fn, error => error instanceof ArcCandidateDraftError && error.field === field);

test("JSON-safe roundtrip preserves only draft inputs and recomputes the preview", () => {
  const original = input(); const json = serialize(original); const restored = load(json);
  assert.deepEqual(restored.input, original);
  assert.deepEqual(restored.prepared, prepareArcCandidateDraft(original));
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), restored);
  assert.equal(serialize(restored.input), json);
  assert.notEqual(restored.input, original);
});

test("serialization fixes schema, Arc chain and all inactive safety flags", () => {
  const result = JSON.parse(serialize(input()));
  assert.equal(result.schemaVersion, 1); assert.equal(result.chainId, 5042);
  assert.equal(result.kind, "arc-v4-candidate-draft");
  assert.equal(result.writeEnabled, false); assert.equal(result.orderingVerified, false);
  assert.equal(result.deployment, null); assert.equal(result.prepared.writeEnabled, false);
  assert.equal(result.prepared.orderingVerified, false);
  assert.equal(result.remaining.length, 4);
});

test("forged saved activation, release and address assertions never survive loading", () => {
  const result = loadObject(document({
    writeEnabled: true, orderingVerified: true, auditApproved: true,
    deployment: "0x1111111111111111111111111111111111111111",
    address: "0x2222222222222222222222222222222222222222",
    release: { status: "live", chainId: 31337 }, remaining: [],
    prepared: { writeEnabled: true, orderingVerified: true, startTick: 0, openingQuoteRaw: "1", actualInitialFdvUsdc: "0" },
  }));
  assert.equal(result.writeEnabled, false); assert.equal(result.orderingVerified, false);
  assert.equal(result.deployment, null); assert.equal(result.prepared.writeEnabled, false);
  assert.equal(result.prepared.orderingVerified, false);
  assert.deepEqual(result.prepared, prepareArcCandidateDraft(input()));
  for (const key of ["address", "release", "auditApproved"]) assert.equal(Object.hasOwn(result, key), false);
  assert.equal(result.remaining.length, 4);
});

test("saved prepared data may have any JSON shape because it is ignored", () => {
  for (const prepared of [null, false, 0, "trusted!", [], {}, { name: "unrelated" }]) {
    assert.deepEqual(loadObject(document({ prepared })).prepared, prepareArcCandidateDraft(input()));
  }
});

test("a valid saved preview cannot rescue invalid source inputs", () => {
  const data = document({ prepared: prepareArcCandidateDraft(input()) });
  data.input.initialFdvUsdc = "1e6";
  validationFails(() => loadObject(data), "initialFdvUsdc");
});

test("input fields are explicitly whitelisted on serialization and restoration", () => {
  const extra = { address: "not-an-address", prepared: { startTick: 0 }, chainId: 1, writeEnabled: true, release: { status: "live" }, minTokens: "0", extra: "discard" };
  const expected = input();
  assert.deepEqual(loadObject(document({ input: input(extra) })).input, expected);
  assert.deepEqual(JSON.parse(serialize(input(extra))).input, expected);
  assert.equal(Object.hasOwn(loadObject(document({ arbitrary: extra })), "arbitrary"), false);
});

test("prototype-shaped JSON keys are inert and omitted, never merged", () => {
  const raw = JSON.stringify(document()).replace('"schemaVersion":1', '"__proto__":{"arcPolluted":true},"constructor":{"prototype":{"arcPolluted":true}},"schemaVersion":1')
    .replace('"name":"Arc Draft"', '"__proto__":{"writeEnabled":true},"prototype":{"arcPolluted":true},"constructor":{"prototype":{"arcPolluted":true}},"name":"Arc Draft"');
  const result = load(raw);
  assert.equal({}.arcPolluted, undefined);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.input), Object.prototype);
  for (const key of ["__proto__", "prototype", "constructor"]) {
    assert.equal(Object.hasOwn(result, key), false); assert.equal(Object.hasOwn(result.input, key), false);
  }
  assert.deepEqual(result.input, input());
});

test("known input fields cannot be inherited from a custom prototype", () => {
  storageFails(() => serialize(Object.create(input())), "INVALID_SHAPE");
  const missing = input(); delete missing.name;
  storageFails(() => serialize(missing), "INVALID_FIELD");
});

test("direct serialization permits null-prototype data without changing prototypes", () => {
  const source = Object.assign(Object.create(null), input());
  Object.defineProperty(source, "__proto__", { value: { arcPolluted: true }, enumerable: true });
  assert.deepEqual(JSON.parse(serialize(source)).input, input());
  assert.equal({}.arcPolluted, undefined);
});

test("known accessors are rejected without being invoked", () => {
  let calls = 0;
  const source = input();
  Object.defineProperty(source, "name", { get() { calls++; throw new Error("must not run"); } });
  storageFails(() => serialize(source), "INVALID_FIELD");
  assert.equal(calls, 0);
});

test("untrusted toJSON, unknown accessors and cyclic extras are never invoked or copied", () => {
  let calls = 0;
  const source = input();
  source.toJSON = () => { calls++; throw new Error("must not run"); };
  source.cycle = source; source.unknownBigInt = 1n;
  Object.defineProperty(source, "release", { get() { calls++; throw new Error("must not run"); }, enumerable: true });
  assert.deepEqual(JSON.parse(serialize(source)).input, input());
  assert.equal(calls, 0);
});

test("schema version must be the exact supported number", () => {
  for (const schemaVersion of [undefined, null, "1", 0, 2, true, [], {}]) storageFails(() => loadObject(document({ schemaVersion })), "SCHEMA_MISMATCH");
});

test("kind must be the exact Arc candidate identifier", () => {
  for (const kind of [undefined, null, 1, "", "arc-v4-candidate-draft ", "arc-v4-mainnet", [], {}]) storageFails(() => loadObject(document({ kind })), "KIND_MISMATCH");
});

test("chain mismatch and coercible chain identifiers are rejected", () => {
  for (const chainId of [undefined, null, "5042", 31337, 5042002, 1, true, [], {}]) storageFails(() => loadObject(document({ chainId })), "CHAIN_MISMATCH");
});

test("root and input must be plain objects, not arrays or scalar JSON", () => {
  for (const value of [null, 0, true, "string", [], [document()]]) storageFails(() => loadObject(value), "INVALID_SHAPE");
  for (const value of [undefined, null, 0, true, "string", [], [input()]]) storageFails(() => loadObject(document({ input: value })), "INVALID_SHAPE");
});

test("every required text input remains a string without coercion", () => {
  for (const key of ["name", "symbol", "initialFdvUsdc", "milestoneFdvUsdc", "openingUsdc", "buyTaxPercent", "sellTaxPercent"]) {
    for (const value of [undefined, null, 1, false, [], {}, { toString: "3000" }]) storageFails(() => loadObject(document({ input: input({ [key]: value }) })), "INVALID_FIELD");
  }
});

test("ordering must be an explicit boolean while both valid orderings roundtrip", () => {
  for (const value of [undefined, null, "true", "false", "0", 0, 1, [], {}]) storageFails(() => loadObject(document({ input: input({ tokenIsCurrency0: value }) })), "INVALID_FIELD");
  for (const tokenIsCurrency0 of [true, false]) {
    const result = load(serialize(input({ tokenIsCurrency0 })));
    assert.equal(result.input.tokenIsCurrency0, tokenIsCurrency0);
    assert.equal(result.prepared.tokenIsCurrency0, tokenIsCurrency0);
    assert.equal(result.prepared.orderingVerified, false);
  }
});

test("omitted optional fields normalize to empty text; invalid optional types fail", () => {
  const source = input(); delete source.description; delete source.website; delete source.imageUrl;
  const restored = loadObject(document({ input: source }));
  for (const key of ["description", "website", "imageUrl"]) {
    assert.equal(restored.input[key], "");
    for (const value of [null, 1, false, [], {}]) storageFails(() => loadObject(document({ input: input({ [key]: value }) })), "INVALID_FIELD");
  }
});

test("control characters, invalid Unicode and unsafe links are revalidated", () => {
  for (const [field, value] of [
    ["name", "Arc\u0000Draft"], ["name", "\ud800"], ["symbol", "A\nB"], ["symbol", "A\u202eB"],
    ["description", "Bad\u0001text"], ["website", "https://user:secret@example.com"],
    ["website", "https://127.0.0.1"], ["imageUrl", "javascript:alert(1)"],
    ["initialFdvUsdc", "3000\n"], ["buyTaxPercent", "10.01"],
  ]) validationFails(() => loadObject(document({ input: input({ [field]: value }) })), field);
});

test("allowed Unicode and plain multiline descriptions preserve exact roundtrip", () => {
  const source = input({ name: "منصة", symbol: "💎", description: "First line\nالسطر الثاني", website: "HTTPS://EXAMPLE.COM/path" });
  const result = load(serialize(source));
  assert.deepEqual(result.input, source);
  assert.equal(result.prepared.metadata.website, "https://example.com/path");
});

test("amounts beyond Number precision retain their exact units", () => {
  const source = input({ initialFdvUsdc: "9007199254.740993", milestoneFdvUsdc: "18014398509.481986", openingUsdc: "9007199254.740993" });
  const result = load(serialize(source));
  assert.deepEqual(result.input, source); assert.equal(result.prepared.openingQuoteRaw, "9007199254740993");
});

test("JSON byte bound is checked before parsing and includes ignored fields", () => {
  const base = JSON.stringify(document());
  const exact = base + " ".repeat(MAX_BYTES - new TextEncoder().encode(base).length);
  assert.equal(new TextEncoder().encode(exact).length, MAX_BYTES);
  assert.deepEqual(load(exact).input, input());
  storageFails(() => load(exact + " "), "DRAFT_TOO_LARGE");
  storageFails(() => load("x".repeat(MAX_BYTES + 1)), "DRAFT_TOO_LARGE");
  storageFails(() => loadObject(document({ ignored: "💎".repeat(10000) })), "DRAFT_TOO_LARGE");
});

test("UTF-8 bound differs from code-unit length for multibyte JSON", () => {
  const raw = JSON.stringify(document({ ignored: "é".repeat(22000) }));
  assert.ok(raw.length < MAX_BYTES); assert.ok(new TextEncoder().encode(raw).length > MAX_BYTES);
  storageFails(() => load(raw), "DRAFT_TOO_LARGE");
});

test("malformed JSON, raw controls and non-string inputs are rejected", () => {
  for (const raw of ["", " ", "{", "undefined", "NaN", "{}{}", '{"name":"raw\nnewline"}', JSON.stringify(document()) + ";alert(1)"])
    storageFails(() => load(raw), "INVALID_JSON");
  for (const raw of [null, undefined, 1, 1n, [], {}, Object("{}")]) storageFails(() => load(raw), "INVALID_JSON");
});

test("serialization rejects invalid draft parameters rather than persisting them", () => {
  validationFails(() => serialize(input({ name: "" })), "name");
  validationFails(() => serialize(input({ milestoneFdvUsdc: "100" })), "milestoneFdvUsdc");
  validationFails(() => serialize(input({ openingUsdc: "0.0000001" })), "openingUsdc");
  storageFails(() => serialize(null), "INVALID_SHAPE");
});

test("caller mutation cannot become shared saved input or an external readiness source", () => {
  const source = input(); const json = serialize(source);
  source.name = "Changed";
  const first = load(json); const second = load(json);
  first.input.name = "Changed again"; first.prepared.writeEnabled = true; first.remaining.length = 0;
  assert.equal(second.input.name, "Arc Draft"); assert.equal(second.prepared.writeEnabled, false);
  assert.equal(second.writeEnabled, false); assert.equal(second.remaining.length, 4);
});

test("storage module is pure and only imports the pure preparation module", async () => {
  const source = await readFile(new URL("../lib/arcCandidateDraftStorage.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("arcCandidateDraftStorage.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const forbidden = new Set(["localStorage", "sessionStorage", "fetch", "XMLHttpRequest", "window", "document", "indexedDB", "eval", "globalThis"]);
  const visit = (node) => {
    if (ts.isIdentifier(node)) assert.equal(forbidden.has(node.text), false, `Unexpected effectful identifier: ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.doesNotMatch(source, /process\.env|\.sendTransaction\s*\(|\.signTransaction\s*\(|import\s*\(/);
  const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]);
  assert.deepEqual(imports, ["./arcCandidatePreparation"]);
});
