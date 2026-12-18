// Offline component tests: actual TSX and pure validators, explicit hook transitions,
// and React server rendering. No browser, wallet, network or DOM package is needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compiled = new Map();
const input = (extra = {}) => ({ name: "Arc Draft", symbol: "aRc3", metadataURI: "https://example.com/token.json",
  startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40", creatorTaxPercent: "0",
  launchTaxPercent: "0", launchTaxDurationSeconds: "0", lpMode: "lock", lockDurationSeconds: "7776000",
  tokenIsCurrency0: true, ...extra });
const plain = value => JSON.parse(JSON.stringify(value));

function loader(stubs = {}, globals = {}) {
  const cache = new Map();
  function load(relative) {
    const filename = path.isAbsolute(relative) ? relative : path.join(root, relative);
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = { exports: {} }; cache.set(filename, mod);
    if (!compiled.has(filename)) compiled.set(filename, ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText);
    const localRequire = id => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.startsWith("@/") || id.startsWith(".")) {
        const location = id.startsWith("@/") ? path.join(root, id.slice(2)) : path.resolve(path.dirname(filename), id);
        const target = [location, `${location}.ts`, `${location}.tsx`].find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        assert.ok(target, `Cannot resolve ${id} from ${filename}`); return load(target);
      }
      // Loading unexpected wallet/client packages is a test failure, not a live fallback.
      assert.ok(["react", "react/jsx-runtime", "viem"].includes(id), `Unexpected external dependency: ${id}`);
      return require(id);
    };
    const names = Object.keys(globals);
    const run = vm.runInThisContext(`(function(require,module,exports,${names.join(",")}) {\n${compiled.get(filename)}\n})`, { filename });
    run(localRequire, mod, mod.exports, ...Object.values(globals));
    return mod.exports;
  }
  return load;
}

// This intentionally models only the hooks used by these components. Event handlers
// are invoked explicitly; it is not a substitute for hydration/browser interaction QA.
function harness(relative, exportName, initialProps = {}, extraStubs = {}, globals = {}) {
  const slots = []; let cursor = 0; let props = initialProps; let tree;
  const react = { ...React,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
      assert.equal(slots[index].kind, "state");
      return [slots[index].value, value => { slots[index].value = typeof value === "function" ? value(slots[index].value) : value; }];
    },
    useMemo(calculate, dependencies) {
      const index = cursor++; const old = slots[index];
      if (!old || !dependencies || dependencies.some((value, i) => !Object.is(value, old.dependencies?.[i]))) slots[index] = { kind: "memo", value: calculate(), dependencies };
      assert.equal(slots[index].kind, "memo"); return slots[index].value;
    },
    useEffect() { assert.fail("Review/import components must not perform automatic effects"); },
    useLayoutEffect() { assert.fail("Review/import components must not perform automatic effects"); },
  };
  const load = loader({ react, ...extraStubs }, globals);
  const Component = load(relative)[exportName];
  const h = { load, Component, render(nextProps = props) { props = nextProps; cursor = 0; tree = Component(props); return tree; },
    get tree() { return tree; }, html() { return renderToStaticMarkup(tree); } };
  h.render(); return h;
}
function elements(tree) {
  const found = [];
  function visit(value) {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (React.isValidElement(value)) { found.push(value); visit(value.props.children); }
  }
  visit(tree); return found;
}
function one(h, predicate) {
  const found = elements(h.tree).filter(predicate); assert.equal(found.length, 1, "Expected exactly one matching element"); return found[0];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
const button = (h, label) => one(h, e => e.type === "button" && text(e).includes(label));
const textarea = h => one(h, e => e.type === "textarea");
function paste(h, json) { textarea(h).props.onChange({ target: { value: json } }); h.render(); }
function importClick(h) { button(h, "Import & replace").props.onClick(); h.render(); }
function importer() {
  const imports = []; const h = harness("components/arc/ArcV3DraftImport.tsx", "ArcV3DraftImport", { onImport: value => imports.push(value) });
  return { h, imports, storage: h.load("lib/arcV3DraftStorage.ts") };
}
function intentReview(source = input()) {
  return harness("components/arc/ArcV3IntentReview.tsx", "ArcV3IntentReview", { input: source });
}
function intentJson(h) {
  button(h, "parameter JSON").props.onClick(); h.render(); return JSON.parse(textarea(h).props.value);
}

function studio() {
  const storageCalls = []; let saved = null;
  const h = harness("components/arc/ArcV3Studio.tsx", "ArcV3Studio", {}, {
    "next/link": ({ children, ...props }) => React.createElement("a", props, children),
    "@/components/ChainLogo": { ChainLogo: () => null }, "@/components/arc/ArcVenueNav": { ArcVenueNav: () => null },
    "@/components/arc/ArcV3LaunchAction": { ArcV3LaunchAction: () => null },
    "@/components/icons": { ArrowRight: () => null, Check: () => null, Lock: () => null },
    "@/lib/basePath": { withBase: value => value }, "@/app/(site)/create/create.module.css": new Proxy({}, { get: (_, key) => String(key) }),
  }, { localStorage: {
    getItem(key) { storageCalls.push(["get", key]); return saved; },
    setItem(key, value) { storageCalls.push(["set", key, value]); saved = value; },
  }, document: new Proxy({}, { get() { assert.fail("No automatic document/download access allowed"); } }) });
  const setField = (id, value) => { one(h, e => e.props.id === id && typeof e.props.onChange === "function").props.onChange({ target: { value } }); h.render(); };
  const review = () => { let prevented = false; one(h, e => e.type === "form").props.onSubmit({ preventDefault() { prevented = true; } }); h.render(); assert.equal(prevented, true); };
  const reviewed = () => elements(h.tree).some(e => e.type?.name === "ArcV3IntentReview");
  const makeValid = () => { setField("v3-name", "Arc Draft"); setField("v3-symbol", "aRc3"); review(); assert.equal(reviewed(), true); };
  return { h, storageCalls, setSaved(value) { saved = value; }, setField, review, reviewed, makeValid };
}

test("import server markup is explicitly user-triggered, bounded and accessible", () => {
  let callbacks = 0; const Component = loader()("components/arc/ArcV3DraftImport.tsx").ArcV3DraftImport;
  const html = renderToStaticMarkup(React.createElement(Component, { onImport: () => callbacks++ }));
  assert.equal(callbacks, 0); assert.match(html, /maxlength="40000"/i); assert.match(html, /type="button"[^>]*disabled=""/);
  assert.match(html, /aria-describedby="v3-import-hint"/); assert.match(html, /Never paste keys or seed phrases/);
  assert.doesNotMatch(html, /<form|type="password"|<script/);
});

test("valid import invokes only the explicit callback and discards saved trust claims", () => {
  const { h, imports, storage } = importer(); const envelope = JSON.parse(storage.serializeArcV3Draft(input()));
  envelope.prepared = { token: "forged", writeEnabled: true }; envelope.deployment = { approved: true }; envelope.writeEnabled = true;
  Object.defineProperty(envelope.input, "__proto__", { value: { mainnetApproved: true }, enumerable: true });
  envelope.input.release = { mainnetApproved: true };
  paste(h, JSON.stringify(envelope)); assert.equal(imports.length, 0); importClick(h);
  assert.equal(imports.length, 1); assert.deepEqual(plain(imports[0]), input()); assert.equal({}.mainnetApproved, undefined); assert.equal(textarea(h).props.value, "");
  assert.equal(button(h, "Import & replace").props.disabled, true); assert.equal(elements(h.tree).some(e => e.props.role === "alert"), false);
});

test("invalid JSON leaves callback untouched and preserves pasted text with an alert", () => {
  const { h, imports } = importer(); paste(h, "{not json"); importClick(h);
  assert.deepEqual(imports, []); assert.equal(textarea(h).props.value, "{not json"); assert.equal(textarea(h).props["aria-invalid"], true);
  assert.match(text(one(h, e => e.props.role === "alert")), /current draft was kept/);
});

test("schema, chain, typed-field and unsafe metadata errors never invoke import", () => {
  const changes = [v => { v.kind = "arc-v4-draft"; }, v => { v.schemaVersion = 2; }, v => { v.chainId = "5042"; },
    v => { v.input.initialBuyUsdc = 40; }, v => { v.input.metadataURI = "javascript:alert(1)"; }, v => { v.input.name = "bad\u0000name"; }];
  for (const mutate of changes) {
    const { h, imports, storage } = importer(); const envelope = JSON.parse(storage.serializeArcV3Draft(input())); mutate(envelope);
    paste(h, JSON.stringify(envelope)); importClick(h); assert.equal(imports.length, 0); assert.equal(textarea(h).props["aria-invalid"], true);
  }
});

test("storage byte limit still rejects oversized JSON when textarea maxlength is bypassed", () => {
  for (const padding of ["a".repeat(40_001), "é".repeat(21_000)]) {
    const { h, imports, storage } = importer(); const saved = JSON.parse(storage.serializeArcV3Draft(input())); saved.untrustedPadding = padding;
    paste(h, JSON.stringify(saved)); importClick(h); assert.equal(imports.length, 0); assert.match(h.html(), /40 KB limit/);
  }
});

test("editing clears import error; successful retry clears text and cannot auto-repeat", () => {
  const { h, imports, storage } = importer(); paste(h, "null"); importClick(h);
  paste(h, storage.serializeArcV3Draft(input())); assert.equal(textarea(h).props["aria-invalid"], false);
  importClick(h); h.render(); h.render(); assert.equal(imports.length, 1); assert.equal(textarea(h).props.value, "");
});

test("valid Unicode draft imports unchanged even when its symbol cannot map to the client", () => {
  const { h, imports, storage } = importer(); const source = input({ name: "منصة 💎", symbol: "ق" });
  paste(h, storage.serializeArcV3Draft(source)); importClick(h); assert.deepEqual(plain(imports[0]), source);
});

test("normal intent server render preserves identity and labels the quote as absent", () => {
  const Component = loader()("components/arc/ArcV3IntentReview.tsx").ArcV3IntentReview;
  const html = renderToStaticMarkup(React.createElement(Component, { input: input() }));
  assert.match(html, /Arc Draft · aRc3/); assert.match(html, /3000 → 69000 USDC/); assert.match(html, /7776000 seconds/);
  assert.match(html, /Executable quote<\/dt><dd[^>]*>None/); assert.match(html, /2% · not a fee/);
  assert.match(html, /not a transaction/); assert.match(html, /No wallet, deployment or quote is bound/); assert.doesNotMatch(html, /<textarea|type="submit"/);
});

test("canonical amount, HTTPS and effective lock adjustments remain visible and exact", () => {
  const source = input({ startMarketCapUsdc: "3000.120000", endMarketCapUsdc: "69000.000001", initialBuyUsdc: "9007199254.740993",
    metadataURI: "HTTPS://EXAMPLE.COM/token.json", lockDurationSeconds: "1", creatorTaxPercent: "1.25" });
  const h = intentReview(source); const html = h.html();
  assert.match(html, /Adjusted client fields/); assert.match(html, /7776000 seconds/); assert.match(html, /9007199254\.740993 USDC/);
  assert.match(html, /insignificant trailing zeros/); assert.match(html, /Validated HTTPS URI/); assert.match(html, /original draft remains unchanged/);
  const result = intentJson(h); assert.equal(result.clientParameters.startMarketCapUsdc, "3000.12"); assert.equal(result.clientParameters.taxBps, 125);
  assert.equal(result.clientParameters.metadataURI, "https://example.com/token.json"); assert.equal(result.input.lockDurationSeconds, "1");
  assert.equal(result.prepared.initialBuyUsdcRaw, "9007199254740993"); assert.equal(source.lockDurationSeconds, "1");
});

test("burn review says permanent burn and maps ignored duration to client zero", () => {
  const source = input({ lpMode: "burn", lockDurationSeconds: "4294967295" }); const h = intentReview(source);
  assert.match(h.html(), /None · permanent burn/); const result = intentJson(h);
  assert.equal(result.clientParameters.lpMode, 1); assert.equal(result.clientParameters.lockDuration, 0);
  assert.equal(result.input.lockDurationSeconds, "4294967295"); assert.ok(result.normalizations.some(row => row.kind === "ignored-lock"));
});

test("incompatible Unicode symbol produces honest intent error without renaming the draft", () => {
  for (const symbol of ["💎", "ق", "é", "A-B"]) {
    const source = input({ symbol }); const h = intentReview(source);
    assert.equal(h.load("lib/arcV3Preparation.ts").prepareArcV3Draft(source).params.symbol, symbol);
    assert.match(text(one(h, e => e.props.role === "alert")), /ASCII letters and digits/);
    assert.match(h.html(), /Edit the symbol yourself/); assert.match(h.html(), /Your draft is unchanged/);
    assert.equal(source.symbol, symbol); assert.equal(elements(h.tree).some(e => e.type === "button"), false);
  }
});

test("one-order-only range cannot become a misleading launch intent", () => {
  const source = input({ tokenIsCurrency0: false, startMarketCapUsdc: "2969.963133", endMarketCapUsdc: "2969.963134" });
  const h = intentReview(source); assert.ok(h.load("lib/arcV3Preparation.ts").prepareArcV3Draft(source));
  assert.match(h.html(), /both possible CREATE orderings/); assert.match(h.html(), /Your draft is unchanged/);
  assert.equal(elements(h.tree).some(e => e.type === "textarea"), false);
});

test("parameter JSON is readonly, unbound and never portable-draft or wallet approval", () => {
  const h = intentReview(); assert.equal(button(h, "parameter JSON").props["aria-expanded"], false);
  const result = intentJson(h); const area = textarea(h); assert.equal(area.props.readOnly, true);
  assert.equal(area.props["aria-label"], "Unbound V3 launch parameter JSON"); assert.equal(result.kind, "arc-v3-launch-intent");
  assert.equal(result.quote, null); assert.equal(result.writeEnabled, false); assert.equal(result.fingerprintIsAuthorization, false);
  assert.equal(result.orderingVerified, false); assert.equal(result.tickSpacingVerified, false); assert.equal(result.binding.status, "unbound");
  assert.equal(result.binding.account, null); assert.equal(result.binding.deployment, null);
  for (const flag of ["accountVerified", "chainVerified", "deploymentVerified"]) assert.equal(result.binding[flag], false);
  assert.match(h.html(), /fingerprint detects changed inputs; it is not approval/); assert.match(h.html(), /separate from the portable draft/);
  button(h, "parameter JSON").props.onClick(); h.render(); assert.equal(elements(h.tree).some(e => e.type === "textarea"), false);
});

test("intent recalculates from changed props rather than reusing stale parameters", () => {
  const h = intentReview(); const before = intentJson(h);
  h.render({ input: input({ initialBuyUsdc: "41" }) }); const after = JSON.parse(textarea(h).props.value);
  assert.equal(after.clientParameters.initialBuyUsdc, "41"); assert.notEqual(after.fingerprint, before.fingerprint);
});

test("Studio starts with no parameter review and submits only a local validated draft", () => {
  const f = studio(); assert.equal(f.reviewed(), false); assert.deepEqual(f.storageCalls, []);
  f.review(); assert.equal(f.reviewed(), false); f.makeValid(); assert.deepEqual(f.storageCalls, []);
  const intent = one(f.h, e => e.type?.name === "ArcV3IntentReview"); const saved = JSON.parse(intent.key);
  assert.equal(saved.kind, "arc-v3-draft"); assert.equal(saved.writeEnabled, false); assert.equal(saved.deployment, null);
  assert.equal(button(f.h, "Save on device").props.disabled, false);
});

test("every editable V3 field clears reviewed state and disables draft exports", () => {
  const changes = [["v3-name", "Changed"], ["v3-symbol", "OTHER"], ["v3-metadata", "https://example.org/meta"],
    ["v3-start", "3100"], ["v3-end", "70000"], ["v3-opening", "41"], ["v3-lock-duration", "15552000"],
    ["v3-ordering", "1"], ["v3-creator-tax", "1"], ["v3-launch-tax", "2"], ["v3-tax-duration", "600"]];
  const f = studio(); f.makeValid();
  for (const [id, value] of changes) {
    // Start each edit from a reviewed valid import, so tax field pairing is irrelevant.
    one(f.h, e => e.type?.name === "ArcV3DraftImport").props.onImport(input()); f.h.render(); f.review();
    f.setField(id, value); assert.equal(f.reviewed(), false, id);
    assert.equal(button(f.h, "Save on device").props.disabled, true, id); assert.equal(button(f.h, "Download JSON").props.disabled, true, id);
  }
  assert.deepEqual(f.storageCalls, []);
});

test("switching to burn clears both stale review and the hidden lock duration", () => {
  const f = studio(); f.makeValid(); one(f.h, e => e.type === "input" && e.props.type === "radio" && e.props.value === "burn").props.onChange(); f.h.render();
  assert.equal(f.reviewed(), false); assert.equal(elements(f.h.tree).some(e => e.props.id === "v3-lock-duration"), false);
  f.review(); const intent = one(f.h, e => e.type?.name === "ArcV3IntentReview");
  assert.equal(intent.props.input.lpMode, "burn"); assert.equal(intent.props.input.lockDurationSeconds, "0");
});

test("import replaces fields but clears review and JSON without saving automatically", () => {
  const f = studio(); f.makeValid(); button(f.h, "V3 draft JSON").props.onClick(); f.h.render();
  assert.equal(elements(f.h.tree).some(e => e.type === "textarea"), true);
  one(f.h, e => e.type?.name === "ArcV3DraftImport").props.onImport(input({ name: "Imported", symbol: "IMP" })); f.h.render();
  assert.equal(f.reviewed(), false); assert.equal(elements(f.h.tree).some(e => e.type === "textarea"), false);
  assert.equal(one(f.h, e => e.type === "input" && e.props.id === "v3-name").props.value, "Imported"); assert.deepEqual(f.storageCalls, []);
});

test("saved-draft restore clears review; invalid stored data preserves current fields", () => {
  const f = studio(); f.makeValid(); const storage = f.h.load("lib/arcV3DraftStorage.ts");
  f.setSaved(storage.serializeArcV3Draft(input({ name: "Restored" }))); button(f.h, "Load saved V3 fields").props.onClick(); f.h.render();
  assert.equal(f.reviewed(), false); assert.equal(one(f.h, e => e.type === "input" && e.props.id === "v3-name").props.value, "Restored");
  assert.deepEqual(f.storageCalls.map(row => row[0]), ["get"]);
  f.review(); f.setSaved("{malformed"); button(f.h, "Load saved V3 fields").props.onClick(); f.h.render();
  assert.equal(one(f.h, e => e.type === "input" && e.props.id === "v3-name").props.value, "Restored");
  assert.match(text(one(f.h, e => e.props.role === "status")), /current fields were kept/);
});

test("device save occurs only after explicit review then explicit save", () => {
  const f = studio(); button(f.h, "Save on device").props.onClick(); assert.deepEqual(f.storageCalls, []);
  f.makeValid(); assert.deepEqual(f.storageCalls, []); button(f.h, "Save on device").props.onClick(); f.h.render();
  assert.equal(f.storageCalls.length, 1); assert.equal(f.storageCalls[0][0], "set"); assert.equal(f.storageCalls[0][1], "0xvault.arc-v3-draft.v1");
  const saved = JSON.parse(f.storageCalls[0][2]); assert.equal(saved.kind, "arc-v3-draft"); assert.equal(saved.writeEnabled, false);
});

test("review/import source has no effect, network, wallet or automatic storage integration", () => {
  for (const file of ["ArcV3DraftImport.tsx", "ArcV3IntentReview.tsx"]) {
    const source = fs.readFileSync(path.join(root, "components/arc", file), "utf8");
    assert.doesNotMatch(source, /useEffect|useLayoutEffect|localStorage|sessionStorage|fetch\s*\(|useAccount|useWallet|writeContract|sendTransaction|signMessage|arcLaunch|wagmi/);
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const imported = ast.statements.filter(ts.isImportDeclaration).map(node => node.moduleSpecifier.text);
    assert.ok(imported.every(id => ["react", "@/lib/arcV3DraftStorage", "@/lib/arcV3Preparation", "@/lib/arcV3LaunchIntent"].includes(id)));
  }
  const studioSource = fs.readFileSync(path.join(root, "components/arc/ArcV3Studio.tsx"), "utf8");
  assert.match(studioSource, /reviewed && <ArcV3IntentReview key=\{reviewed\} input=\{input\}/);
  assert.doesNotMatch(studioSource, /useEffect|useLayoutEffect|fetch\s*\(|writeContract|sendTransaction|arcLaunch|useAccount|useWallet|wagmi/);
});
