import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { getAddress, keccak256, stringToHex } from "viem";
import ts from "typescript";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./arcV3Preparation" && context.parentURL?.endsWith("/arcV3LaunchIntent.ts")) return nextResolve("./arcV3Preparation.ts", context);
  if (specifier === "./arcCandidatePreparation" && context.parentURL?.endsWith("/arcV3Preparation.ts")) return nextResolve("./arcCandidatePreparation.ts", context);
  return nextResolve(specifier, context);
} });
const { prepareArcV3LaunchIntent: intent, ArcV3LaunchIntentError } = await import("../lib/arcV3LaunchIntent.ts");
const { prepareArcV3Draft, ArcV3DraftError } = await import("../lib/arcV3Preparation.ts");
const input = (extra = {}) => ({ name: "Arc Draft", symbol: "aRc3", metadataURI: "https://example.com/token.json", startMarketCapUsdc: "3000.000000", endMarketCapUsdc: "69000.000000", initialBuyUsdc: "40.000000", creatorTaxPercent: "1.25", launchTaxPercent: "2.50", launchTaxDurationSeconds: "600", lpMode: "lock", lockDurationSeconds: "1", tokenIsCurrency0: true, ...extra });
const context = (extra = {}, deploymentExtra = {}) => ({ account: "0x1111111111111111111111111111111111111111", chainId: 5042,
  deployment: { launcher: "0x2222222222222222222222222222222222222222", router: "0x3333333333333333333333333333333333333333", locker: "0x4444444444444444444444444444444444444444", factory: "0xf0db7b58379503491d857dB50AC9ece64c653918", usdc: "0x3600000000000000000000000000000000000000", feeTier: 10000, tickSpacing: 200, manifestDigest: `0x${"ab".repeat(32)}`, ...deploymentExtra }, ...extra });
const fails = (fn, field, code) => assert.throws(fn, error => error instanceof ArcV3LaunchIntentError && (!field || error.field === field) && (!code || error.code === code));

test("unbound intent works without fabricated account or deployment addresses", () => {
  const result = intent(input());
  assert.equal(result.kind, "arc-v3-launch-intent"); assert.equal(result.schemaVersion, 1);
  assert.equal(result.binding.status, "unbound"); assert.equal(result.binding.account, null); assert.equal(result.binding.deployment, null);
  assert.equal(result.binding.chainId, 5042); assert.equal(result.quote, null); assert.equal(result.writeEnabled, false);
  assert.equal(result.fingerprintIsAuthorization, false); assert.equal(result.orderingVerified, false); assert.equal(result.tickSpacingVerified, false);
  assert.equal(result.binding.accountVerified, false); assert.equal(result.binding.chainVerified, false); assert.equal(result.binding.deploymentVerified, false);
  assert.deepEqual(intent(input(), null), result);
});

test("exact client parameters preserve identity and translate only declared units", () => {
  const result = intent(input());
  assert.deepEqual(result.clientParameters, { name: "Arc Draft", symbol: "aRc3", metadataURI: "https://example.com/token.json", taxBps: 125, launchTaxBps: 250, launchTaxDuration: 600, lpMode: 0, lockDuration: 7776000, startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40", slippageBps: 200 });
  assert.equal(result.input.symbol, "aRc3"); assert.equal(result.input.lockDurationSeconds, "1");
  assert.equal(result.prepared.params.lockDuration, "1"); assert.equal(result.prepared.effectiveLockDurationSeconds, "7776000");
  assert.deepEqual(result.prepared, prepareArcV3Draft(input()));
});

test("effective lock floor is a visible normalization without modifying the draft", () => {
  for (const value of ["0", "1", "7775999"]) {
    const result = intent(input({ lockDurationSeconds: value }));
    const change = result.normalizations.find(row => row.field === "lockDurationSeconds");
    assert.equal(change.inputValue, value); assert.equal(change.clientValue, 7776000);
    assert.equal(change.kind, "effective-lock"); assert.equal(change.changed, true);
    assert.equal(result.input.lockDurationSeconds, value);
  }
});

test("duration conversions remain exact through the uint32 maximum", () => {
  for (const [value, number] of [["7776000", 7776000], ["7776001", 7776001], ["4294967295", 4294967295]]) {
    const result = intent(input({ lockDurationSeconds: value }));
    assert.equal(result.clientParameters.lockDuration, number);
    assert.equal(result.normalizations.some(row => row.field === "lockDurationSeconds"), false);
  }
  const result = intent(input({ launchTaxDurationSeconds: "604800" }));
  assert.equal(result.clientParameters.launchTaxDuration, 604800);
});

test("burn maps enum and ignored lock value to exact client zero, never permanent-lock fiction", () => {
  const result = intent(input({ lpMode: "burn", lockDurationSeconds: "4294967295" }));
  assert.equal(result.clientParameters.lpMode, 1); assert.equal(result.clientParameters.lockDuration, 0);
  assert.equal(result.input.lockDurationSeconds, "4294967295"); assert.equal(result.prepared.params.lockDuration, "4294967295");
  const change = result.normalizations.find(row => row.field === "lockDurationSeconds");
  assert.equal(change.kind, "ignored-lock"); assert.equal(change.clientValue, 0);
});

test("canonical amount text loses no USDC unit beyond Number precision", () => {
  const result = intent(input({ initialBuyUsdc: "9007199254.740993", startMarketCapUsdc: "3000.120000", endMarketCapUsdc: "69000.000001" }));
  assert.equal(result.clientParameters.initialBuyUsdc, "9007199254.740993");
  assert.equal(result.prepared.initialBuyUsdcRaw, "9007199254740993");
  assert.equal(result.clientParameters.startMarketCapUsdc, "3000.12"); assert.equal(result.clientParameters.endMarketCapUsdc, "69000.000001");
  const zero = intent(input({ initialBuyUsdc: "0.000000" })); assert.equal(zero.clientParameters.initialBuyUsdc, "0");
});

test("HTTPS normalization is displayed, not silently substituted with inline metadata", () => {
  const result = intent(input({ metadataURI: "HTTPS://EXAMPLE.COM/token.json" }));
  assert.equal(result.input.metadataURI, "HTTPS://EXAMPLE.COM/token.json");
  assert.equal(result.clientParameters.metadataURI, "https://example.com/token.json");
  const change = result.normalizations.find(row => row.field === "metadataURI");
  assert.equal(change.kind, "canonical-text"); assert.equal(change.changed, true);
  const minimal = input(); delete minimal.metadataURI;
  assert.equal(intent(minimal).clientParameters.metadataURI, "");
});

test("incompatible Unicode symbol rejects only intent, not the existing valid draft", () => {
  for (const symbol of ["💎", "ق", "é", "A-B"]) {
    const source = input({ symbol }); assert.equal(prepareArcV3Draft(source).params.symbol, symbol);
    fails(() => intent(source), "symbol", "CLIENT_INCOMPATIBLE_SYMBOL");
    assert.throws(() => intent(source), /Edit the symbol yourself/);
    assert.equal(source.symbol, symbol);
  }
  assert.equal(intent(input({ name: "منصة 💎", symbol: "aRc3" })).clientParameters.name, "منصة 💎");
});

test("both CREATE orderings must match the stricter client's prewallet range policy", () => {
  const source = input({ tokenIsCurrency0: false, startMarketCapUsdc: "2969.963133", endMarketCapUsdc: "2969.963134" });
  assert.ok(prepareArcV3Draft(source).tickLower < prepareArcV3Draft(source).tickUpper);
  fails(() => intent(source), "endMarketCapUsdc", "CLIENT_INCOMPATIBLE_RANGE");
  for (const tokenIsCurrency0 of [true, false]) {
    const result = intent(input({ tokenIsCurrency0 }));
    assert.equal(result.bothOrderingsRangeCompatible, true); assert.equal(result.orderingVerified, false);
  }
});

test("newly invalid input is not rescued by a stored prepared preview or flags", () => {
  const source = input({ startMarketCapUsdc: "1e3", prepared: prepareArcV3Draft(input()), writeEnabled: true, orderingVerified: true });
  assert.throws(() => intent(source), error => error instanceof ArcV3DraftError && error.field === "startMarketCapUsdc");
  const result = intent(input({ prepared: "forged", writeEnabled: true, quote: { output: "1000000" }, release: { auditApproved: true } }));
  assert.equal(result.writeEnabled, false); assert.equal(result.quote, null);
  for (const key of ["prepared", "writeEnabled", "quote", "release"]) assert.equal(Object.hasOwn(result.input, key), false);
});

test("context creates only an immutable declared binding, never deployment approval", () => {
  const result = intent(input(), context());
  assert.equal(result.binding.status, "declared-not-verified"); assert.equal(result.binding.account, context().account);
  assert.equal(result.binding.deployment.manifestDigest, context().deployment.manifestDigest);
  assert.equal(result.binding.deploymentVerified, false); assert.equal(result.binding.accountVerified, false);
  assert.equal(result.binding.chainVerified, false); assert.equal(result.writeEnabled, false);
  assert.match(result.warnings.join("\n"), /User-supplied addresses or manifest hashes are not evidence/);
});

test("unknown context approval claims and prototype-shaped fields cannot upgrade trust", () => {
  const declared = context({ writeEnabled: true, accountVerified: true, chainVerified: true, deploymentVerified: true, auditApproved: true }, { verified: true, release: "mainnet", sourceApproved: true });
  const result = intent(input(), JSON.parse(JSON.stringify(declared).replace('"chainId":5042', '"__proto__":{"polluted":true},"chainId":5042')));
  assert.equal(result.binding.deploymentVerified, false); assert.equal(result.writeEnabled, false); assert.equal({}.polluted, undefined);
  for (const key of ["verified", "release", "sourceApproved"]) assert.equal(Object.hasOwn(result.binding.deployment, key), false);
});

test("partial context and mismatched chain or canonical venue are refused", () => {
  for (const chainId of [1, 5042002, "5042", null, undefined]) fails(() => intent(input(), context({ chainId })), "chainId", "CHAIN_MISMATCH");
  for (const value of [{}, [], "context", { account: context().account, chainId: 5042 }]) fails(() => intent(input(), value));
  fails(() => intent(input(), context({}, { factory: context().deployment.launcher })), "deployment");
  fails(() => intent(input(), context({}, { usdc: "0x5555555555555555555555555555555555555555" })), "deployment", "VENUE_MISMATCH");
  for (const field of ["feeTier", "tickSpacing"]) for (const value of [null, "200", 1]) fails(() => intent(input(), context({}, { [field]: value })), "deployment", "VENUE_MISMATCH");
});

test("invalid addresses and overlapping components do not produce a binding", () => {
  for (const value of ["", "0x1", `0x${"0".repeat(40)}`, ` ${context().account}`, null, 1]) fails(() => intent(input(), context({ account: value })), "account", "INVALID_ADDRESS");
  fails(() => intent(input(), context({}, { locker: context().deployment.router })), "deployment", "OVERLAPPING_ADDRESSES");
  for (const field of ["launcher", "router", "locker", "factory", "usdc"]) fails(() => intent(input(), context({}, { [field]: "invalid" })), field, "INVALID_ADDRESS");
});

test("manifest digest is a nonzero bounded hash declaration, not executable input", () => {
  for (const manifestDigest of ["", "reviewed", "0x12", `0x${"0".repeat(64)}`, `0x${"ab".repeat(33)}`, null, 1]) fails(() => intent(input(), context({}, { manifestDigest })), "manifestDigest");
  const result = intent(input(), context({}, { manifestDigest: `0x${"AB".repeat(32)}` }));
  assert.equal(result.binding.deployment.manifestDigest, `0x${"ab".repeat(32)}`);
});

test("slippage is explicit, bounded and remains a tolerance rather than a quote", () => {
  for (const slippageBps of [0, 1, 200, 5000]) {
    const result = intent(input(), null, { slippageBps });
    assert.equal(result.clientParameters.slippageBps, slippageBps); assert.equal(result.quote, null);
  }
  for (const slippageBps of [-1, 5001, 0.5, "200", 1n, null, NaN, Infinity]) fails(() => intent(input(), null, { slippageBps }), "slippageBps", "INVALID_SLIPPAGE");
  for (const options of [null, [], "200"]) fails(() => intent(input(), null, options), "options");
  assert.equal(intent(input()).normalizations.find(row => row.field === "slippageBps").kind, "explicit-default");
});

test("fingerprint is reproducible from the domain-separated complete review body", () => {
  const result = intent(input(), context()); const { fingerprint, ...body } = result;
  assert.equal(fingerprint, keccak256(stringToHex(`${result.fingerprintDomain}\n${JSON.stringify(body)}`)));
  assert.match(fingerprint, /^0x[0-9a-f]{64}$/); assert.equal(intent(input(), context()).fingerprint, fingerprint);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test("every meaningful draft field and even canonical-text edits invalidate review", () => {
  const base = intent(input()).fingerprint;
  const edits = { name: "Arc Draft Two", symbol: "ARC3", metadataURI: "https://example.com/other.json", startMarketCapUsdc: "3000", endMarketCapUsdc: "70000", initialBuyUsdc: "40.000001", creatorTaxPercent: "1.26", launchTaxPercent: "2.51", launchTaxDurationSeconds: "601", lpMode: "burn", lockDurationSeconds: "2", tokenIsCurrency0: false };
  for (const [field, value] of Object.entries(edits)) assert.notEqual(intent(input({ [field]: value })).fingerprint, base, field);
  assert.notEqual(intent(input(), null, { slippageBps: 201 }).fingerprint, base);
});

test("account, deployment address and manifest changes invalidate the bound fingerprint", () => {
  const base = intent(input(), context()).fingerprint;
  assert.notEqual(intent(input()).fingerprint, base);
  assert.notEqual(intent(input(), context({ account: "0x9999999999999999999999999999999999999999" })).fingerprint, base);
  for (const field of ["launcher", "router", "locker"]) assert.notEqual(intent(input(), context({}, { [field]: "0x8888888888888888888888888888888888888888" })).fingerprint, base, field);
  assert.notEqual(intent(input(), context({}, { manifestDigest: `0x${"cd".repeat(32)}` })).fingerprint, base);
});

test("semantically identical address casing normalizes to the same binding", () => {
  const value = `0x${"abcde".repeat(8)}`;
  assert.equal(intent(input(), context({ account: value })).fingerprint, intent(input(), context({ account: getAddress(value) })).fingerprint);
  fails(() => intent(input(), context({ account: `0x${"ABCDE".repeat(8)}` })), "account", "INVALID_ADDRESS");
});

test("returned intent and all nested reviewed fields are frozen without freezing caller inputs", () => {
  const source = input(); const declared = context(); const result = intent(source, declared);
  function checkFrozen(value) { if (value && typeof value === "object") { assert.equal(Object.isFrozen(value), true); Object.values(value).forEach(checkFrozen); } }
  checkFrozen(result); assert.equal(Object.isFrozen(source), false); assert.equal(Object.isFrozen(declared), false);
  source.name = "Changed"; declared.account = "0x9999999999999999999999999999999999999999";
  assert.equal(result.input.name, "Arc Draft"); assert.equal(result.binding.account, context().account);
  assert.throws(() => { result.clientParameters.lockDuration = 0; }, TypeError);
  assert.throws(() => { result.writeEnabled = true; }, TypeError);
});

test("accessors and inherited fields cannot execute or substitute reviewed data", () => {
  let called = false;
  const source = input(); Object.defineProperty(source, "name", { get() { called = true; return "Changed"; } });
  fails(() => intent(source), "name", "INVALID_FIELD"); assert.equal(called, false);
  fails(() => intent(Object.create(input())), "draft", "INVALID_SHAPE");
  const declared = context(); Object.defineProperty(declared, "account", { get() { called = true; return context().account; } });
  fails(() => intent(input(), declared), "account", "INVALID_FIELD"); assert.equal(called, false);
});

test("unknown input toJSON, cycles and forged fingerprint are discarded", () => {
  const source = input(); source.cycle = source; source.fingerprint = "trusted";
  source.toJSON = () => { throw new Error("must not run"); };
  const result = intent(source); assert.equal(Object.hasOwn(result.input, "cycle"), false);
  assert.notEqual(result.fingerprint, "trusted"); assert.equal(result.fingerprint, intent(input()).fingerprint);
});

test("stored JSON safety/type errors are rejected before creating an intent", () => {
  for (const value of [null, [], 1, "draft"]) fails(() => intent(value), "draft", "INVALID_SHAPE");
  for (const field of ["name", "symbol", "startMarketCapUsdc", "endMarketCapUsdc", "initialBuyUsdc", "creatorTaxPercent", "launchTaxPercent", "launchTaxDurationSeconds", "lockDurationSeconds", "metadataURI"]) fails(() => intent(input({ [field]: null })), field, "INVALID_FIELD");
  assert.throws(() => intent(input({ name: "bad\u0000name" })), ArcV3DraftError);
  assert.throws(() => intent(input({ metadataURI: "javascript:alert(1)" })), ArcV3DraftError);
});

test("required checks and warnings deny all forms of automatic release authorization", () => {
  const result = intent(input()); const requirements = result.requiredFreshChecks.join("\n");
  assert.match(requirements, /raw wallet\/RPC chain 5042/); assert.match(requirements, /approved deployment manifest/);
  assert.match(requirements, /positive net minimum output/); assert.match(requirements, /shared native\/USDC6 balance/);
  assert.match(requirements, /final wallet review/); assert.match(result.warnings.join("\n"), /change detector, not approval or a signature/);
  for (const key of ["calldata", "transaction", "tokenAddress", "poolAddress", "minTokensOut", "deadline", "signer"]) assert.equal(Object.hasOwn(result, key), false);
});

test("module is pure, with no wallet, storage, network or launch-client import", async () => {
  const source = await readFile(new URL("../lib/arcV3LaunchIntent.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("arcV3LaunchIntent.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const forbidden = new Set(["fetch", "window", "document", "localStorage", "sessionStorage", "XMLHttpRequest", "eval", "globalThis", "writeContract", "getAccount", "Date", "parseFloat"]);
  function visit(node) { if (ts.isIdentifier(node)) assert.equal(forbidden.has(node.text), false, node.text); ts.forEachChild(node, visit); }
  visit(ast);
  assert.doesNotMatch(source, /process\.env|Math\.(?:log|log2|log10|pow|sqrt)|client\/arcLaunch|arcV3Release|wagmi/);
  assert.deepEqual([...source.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]), ["viem", "./arcV3Preparation"]);
});
