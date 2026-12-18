// Actual launch-action TSX + wallet-review hook, transpiled offline with explicit
// hook/effect transitions. Client sends are mocked; this is not browser hydration QA.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import React from "react";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compiled = new Map();
const address = n => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
const hash = n => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const sourceInput = (changes = {}) => ({ name: "Arc Draft", symbol: "aRc3", metadataURI: "https://example.com/token.json",
  startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40", creatorTaxPercent: "0",
  launchTaxPercent: "0", launchTaxDurationSeconds: "0", lpMode: "lock", lockDurationSeconds: "7776000", tokenIsCurrency0: true, ...changes });
const result = { txHash: hash(900), token: address(901), pool: address(902), initialTokensOut: 5n, minTokensOut: 4n, creationFeeUsdc: 0n, logoStripped: false };
const forbidden = label => () => assert.fail(`${label} must not be accessed in this offline component test`);
const deniedObject = label => new Proxy({}, { get: forbidden(label), set: forbidden(label) });

function loader(stubs = {}, globals = {}, onRequire = () => {}) {
  const cache = new Map();
  function load(relative) {
    const filename = path.isAbsolute(relative) ? relative : path.join(root, relative);
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = { exports: {} }; cache.set(filename, mod);
    if (!compiled.has(filename)) compiled.set(filename, ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText);
    const localRequire = id => {
      onRequire(id);
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.startsWith("@/") || id.startsWith(".")) {
        const location = id.startsWith("@/") ? path.join(root, id.slice(2)) : path.resolve(path.dirname(filename), id);
        const target = [location, `${location}.ts`, `${location}.tsx`].find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        assert.ok(target, `Cannot resolve ${id}`); return load(target);
      }
      assert.ok(["react", "react/jsx-runtime", "viem"].includes(id), `Unexpected external dependency: ${id}`);
      return require(id);
    };
    const names = Object.keys(globals);
    const run = vm.runInThisContext(`(function(require,module,exports,${names.join(",")}) {\n${compiled.get(filename)}\n})`, { filename });
    run(localRequire, mod, mod.exports, ...Object.values(globals)); return mod.exports;
  }
  return load;
}
function deferred() { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function flush() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
function elements(tree) {
  const all = []; const visit = node => { if (Array.isArray(node)) node.forEach(visit); else if (React.isValidElement(node)) { all.push(node); visit(node.props.children); } };
  visit(tree); return all;
}
function one(h, predicate) { const all = elements(h.tree).filter(predicate); assert.equal(all.length, 1); return all[0]; }
const action = h => one(h, node => node.type === "button" && /Check & review launch|Wallet workflow in progress|Launch verified/.test(text(node)));
const stop = h => one(h, node => node.type === "button" && /Stop new wallet requests/.test(text(node)));
const dialog = h => elements(h.tree).find(node => node.type?.name === "ArcV3WalletReviewDialog");
const request = n => ({ expiresAt: String(Math.floor(Date.now() / 1000) + 120), fingerprint: hash(n) });

const policyModule = loader()("lib/arcV3ExecutionPolicy.ts");
const testPolicy = policyModule.validateArcV3ExecutionPolicy({ schemaVersion: 1, chainId: 5042, reviewId: "offline-component-fixture-not-a-release", sourceSetHash: hash(5), approvalRecordHash: hash(6),
  pins: Object.fromEntries(["launcher", "router", "locker", "library", "factory", "usdc"].map((key, index) => [key, { address: key === "factory" ? "0xf0db7b58379503491d857db50ac9ece64c653918" : key === "usdc" ? "0x3600000000000000000000000000000000000000" : address(10 + index), runtimeHash: hash(10 + index) }])),
  ownership: { launcherOwner: address(30), lockerOwner: address(30) }, economics: { feeRecipient: address(31), tradeFeeBps: 10, tokenFeeBps: 10, creatorLpFeeBps: 5000, creationFeeUsdcRaw: "0" } });

function harness({ policy = "fixture", input = sourceInput(), reviewed = "explicit-test-review", client = async () => result } = {}) {
  const slots = []; let cursor = 0; let tree; let props = { input, reviewed }; let unmounted = false; let afterUnmountWrites = 0;
  let selected = policy === "fixture" ? testPolicy : null; const calls = []; const imports = [];
  const effects = []; const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = { ...React,
    useState(initial) {
      const i = cursor++; if (!(i in slots)) slots[i] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
      assert.equal(slots[i].kind, "state"); return [slots[i].value, value => { if (unmounted) afterUnmountWrites++; slots[i].value = typeof value === "function" ? value(slots[i].value) : value; }];
    },
    useRef(initial) { const i = cursor++; if (!(i in slots)) slots[i] = { kind: "ref", value: { current: initial } }; assert.equal(slots[i].kind, "ref"); return slots[i].value; },
    useCallback(callback, dependencies) {
      const i = cursor++; const old = slots[i]; if (!old || !same(old.dependencies, dependencies)) slots[i] = { kind: "callback", value: callback, dependencies };
      assert.equal(slots[i].kind, "callback"); return slots[i].value;
    },
    useEffect(effect, dependencies) {
      const i = cursor++; const old = slots[i];
      if (!old || !same(old.dependencies, dependencies)) effects.push(() => { old?.cleanup?.(); slots[i] = { kind: "effect", dependencies, cleanup: effect() }; });
      else assert.equal(old.kind, "effect");
    },
    useLayoutEffect: forbidden("unexpected layout effect"),
  };
  const stubs = { react, "@/lib/client/arcLaunch": { launchArcV3Client: async (...args) => { calls.push(args); return client(...args); } } };
  if (policy !== "production") stubs["@/lib/arcV3ExecutionPolicy"] = { ...policyModule, selectedArcV3ExecutionPolicy: () => selected };
  const globals = { localStorage: deniedObject("localStorage"), sessionStorage: deniedObject("sessionStorage"), window: deniedObject("window/wallet"), document: deniedObject("document"), fetch: forbidden("fetch"), process: deniedObject("process/env") };
  const load = loader(stubs, globals, id => { if (id === "@/lib/client/arcLaunch") imports.push(id); });
  const Component = load("components/arc/ArcV3LaunchAction.tsx").ArcV3LaunchAction;
  const h = { calls, imports, load,
    render(next = props) { assert.equal(unmounted, false); props = next; cursor = 0; tree = Component(props); while (effects.length) effects.shift()(); return tree; },
    update(changes) { return h.render({ ...props, ...changes }); },
    setPolicy(value) { selected = value; },
    unmount() { for (const slot of slots) if (slot?.kind === "effect") slot.cleanup?.(); unmounted = true; },
    get tree() { return tree; }, get afterUnmountWrites() { return afterUnmountWrites; },
  };
  h.render(); return h;
}

// Use the real recovery class without invoking any client actions or integrations.
const ArcV3LaunchError = loader({ "wagmi/actions": deniedObject("wagmi actions"), "@/lib/wagmi": { wagmiConfig: {} },
  "@/lib/chains": {}, "@/lib/client/exec": { stripOversizeLogo: forbidden("client metadata integration") },
}, { fetch: forbidden("fetch"), process: deniedObject("process/env"), window: deniedObject("window/wallet") })("lib/client/arcLaunch.ts").ArcV3LaunchError;

test("actual production selector disables even forced clicks without importing or calling a wallet client", async () => {
  assert.equal(policyModule.selectedArcV3ExecutionPolicy(), null);
  const h = harness({ policy: "production" }); assert.equal(action(h).props.disabled, true); assert.match(text(h.tree), /Not released/);
  await action(h).props.onClick(); h.render(); await action(h).props.onClick(); assert.deepEqual(h.imports, []); assert.deepEqual(h.calls, []); assert.equal(dialog(h), undefined);
  h.unmount();
});
test("unreviewed inputs cannot start a wallet workflow even under the explicit test policy", async () => {
  const h = harness({ reviewed: null }); assert.equal(action(h).props.disabled, true); await action(h).props.onClick(); assert.equal(h.imports.length, 0); assert.equal(h.calls.length, 0); h.unmount();
});
test("explicit test policy permits one call on double click with actual canonical intent mapping", async () => {
  const done = deferred(); const h = harness({ input: sourceInput({ initialBuyUsdc: "40.000000" }), client: () => done.promise });
  const click = action(h).props.onClick; const first = click(); const second = click(); await flush(); h.render();
  assert.equal(h.imports.length, 1); assert.equal(h.calls.length, 1); assert.equal(action(h).props.disabled, true);
  assert.equal(h.calls[0][0], "arc-mainnet"); assert.equal(h.calls[0][1].initialBuyUsdc, "40"); assert.equal(h.calls[0][1].lockDuration, 7776000);
  assert.equal(typeof h.calls[0][2], "function"); assert.equal(h.calls[0][3] instanceof AbortSignal, true); assert.equal(h.calls[0][3].aborted, false);
  done.resolve(result); await Promise.all([first, second]); h.render(); assert.match(text(h.tree), /Launch receipt and own registry verified/); assert.equal(action(h).props.disabled, true); h.unmount();
});
test("policy removed between render and click cannot load wallet integrations", async () => {
  const h = harness(); const click = action(h).props.onClick; h.setPolicy(null); await click(); assert.equal(h.imports.length, 0); assert.equal(h.calls.length, 0); h.render(); assert.equal(action(h).props.disabled, true); h.unmount();
});
test("invalid intent fails before dynamic wallet import and leaves an explicit retry available", async () => {
  const h = harness({ input: sourceInput({ symbol: "💎" }) }); await action(h).props.onClick(); h.render();
  assert.equal(h.imports.length, 0); assert.equal(h.calls.length, 0); assert.match(text(h.tree), /ASCII letters and digits/); assert.equal(action(h).props.disabled, false); h.unmount();
});
test("editing before dynamic import settles cancels the generation without calling the client", async () => {
  const h = harness(); const pending = action(h).props.onClick(); h.update({ input: sourceInput({ name: "Changed" }), reviewed: null }); await pending; h.render();
  assert.equal(h.calls.length, 0); assert.equal(action(h).props.disabled, true); h.unmount();
});
test("editing aborts the active signal and cancels the actual pending review hook", async () => {
  const decisions = []; const h = harness({ client: async (_chain, _params, review) => { decisions.push(await review(request(1))); throw Error("Stopped before any wallet call."); } });
  const pending = action(h).props.onClick(); await flush(); h.render(); assert.ok(dialog(h)); const oldDialog = dialog(h); const signal = h.calls[0][3];
  h.update({ input: sourceInput({ name: "Changed" }), reviewed: null }); await pending; h.render();
  assert.equal(signal.aborted, true); assert.deepEqual(decisions, [false]); assert.equal(dialog(h), undefined); assert.equal(action(h).props.disabled, true);
  oldDialog.props.onDecision(true); await flush(); assert.deepEqual(decisions, [false]); assert.equal(h.calls.length, 1); h.unmount();
});
test("clearing only the reviewed marker aborts and rejects pending review", async () => {
  const decisions = []; const h = harness({ client: async (_c, _p, review) => { decisions.push(await review(request(2))); throw Error("Stopped"); } });
  const pending = action(h).props.onClick(); await flush(); h.render(); assert.ok(dialog(h)); h.update({ reviewed: null }); await pending; h.render();
  assert.deepEqual(decisions, [false]); assert.equal(h.calls[0][3].aborted, true); assert.equal(dialog(h), undefined); h.unmount();
});
test("unmount aborts and cancels pending review without late state writes", async () => {
  const decisions = []; const h = harness({ client: async (_c, _p, review) => { decisions.push(await review(request(3))); throw Error("Stopped"); } });
  const pending = action(h).props.onClick(); await flush(); h.render(); assert.ok(dialog(h)); h.unmount(); await pending;
  assert.equal(h.calls[0][3].aborted, true); assert.deepEqual(decisions, [false]); assert.equal(h.afterUnmountWrites, 0);
});
test("unmount before client import completes cannot start the workflow", async () => {
  const h = harness(); const pending = action(h).props.onClick(); h.unmount(); await pending; assert.equal(h.calls.length, 0); assert.equal(h.afterUnmountWrites, 0);
});
test("stop new requests cancels a review and explains that submitted transactions cannot be cancelled", async () => {
  const decisions = []; const h = harness({ client: async (_c, _p, review) => { decisions.push(await review(request(4))); throw Error("Stopped"); } });
  const pending = action(h).props.onClick(); await flush(); h.render(); assert.match(text(h.tree), /submitted transaction cannot be cancelled/);
  stop(h).props.onClick(); await pending; h.render(); assert.equal(h.calls[0][3].aborted, true); assert.deepEqual(decisions, [false]); assert.equal(dialog(h), undefined); h.unmount();
});
test("each review requires its own decision and acceptance reaches the mock client only once", async () => {
  const decisions = []; const h = harness({ client: async (_c, _p, review) => { decisions.push(await review(request(5))); decisions.push(await review(request(6))); return result; } });
  const pending = action(h).props.onClick(); await flush(); h.render(); const first = dialog(h); assert.ok(first); first.props.onDecision(true);
  await flush(); h.render(); const second = dialog(h); assert.ok(second); assert.notEqual(second.key, first.key); first.props.onDecision(true); await flush(); assert.deepEqual(decisions, [true]);
  second.props.onDecision(true); await pending; h.render(); assert.deepEqual(decisions, [true, true]); assert.equal(h.calls.length, 1); assert.match(text(h.tree), /Launch verified/); h.unmount();
});
for (const pendingWrite of ["approval", "launch"]) test(`actual ArcV3LaunchError unknown ${pendingWrite} submission disables recovery retries without a hash`, async () => {
  const error = new ArcV3LaunchError(Error("Wallet response lost"), { approvals: [], pendingWrite });
  assert.equal(error.unknownSubmission, pendingWrite); assert.equal(error.launchTxHash, undefined); assert.deepEqual(error.approvalTxHashes, []);
  const h = harness({ client: async () => { throw error; } }); await action(h).props.onClick(); h.render();
  assert.equal(action(h).props.disabled, true); assert.match(text(h.tree), /Submission status is unknown/); assert.match(text(h.tree), /Automatic retry is disabled/);
  assert.equal(elements(h.tree).filter(node => node.props.role === "alert").length, 1);
  await action(h).props.onClick(); h.update({ input: sourceInput({ name: "Another token" }), reviewed: "new-review" }); await action(h).props.onClick(); assert.equal(h.calls.length, 1); h.unmount();
});
test("actual submitted approval/launch hashes remain visible and block duplicate launches", async () => {
  for (const submitted of [{ approvals: [hash(700)] }, { approvals: [hash(700)], launch: hash(701) }]) {
    const h = harness({ client: async () => { throw new ArcV3LaunchError(Error("Receipt unavailable"), submitted); } }); await action(h).props.onClick(); h.render();
    assert.match(text(h.tree), new RegExp(submitted.launch ?? submitted.approvals[0])); assert.equal(action(h).props.disabled, true);
    await action(h).props.onClick(); assert.equal(h.calls.length, 1); h.unmount();
  }
});
test("ordinary pre-submission failure does not invent submitted hashes or permanently lock retries", async () => {
  const h = harness({ client: async () => { throw Error("No connected wallet"); } }); await action(h).props.onClick(); h.render();
  assert.equal(action(h).props.disabled, false); assert.doesNotMatch(text(h.tree), /Automatic retry is disabled|Launch verified/);
  await action(h).props.onClick(); assert.equal(h.calls.length, 2); h.unmount();
});
test("a verified receipt remains after editing inputs and cannot be submitted again", async () => {
  const h = harness(); await action(h).props.onClick(); h.render();
  for (const value of [result.txHash, result.token, result.pool]) assert.ok(text(h.tree).includes(value));
  h.update({ input: sourceInput({ name: "Different draft" }), reviewed: null }); assert.equal(action(h).props.disabled, true);
  h.update({ reviewed: "new-review" }); await action(h).props.onClick(); assert.equal(h.calls.length, 1);
  for (const value of [result.txHash, result.token, result.pool]) assert.ok(text(h.tree).includes(value)); h.unmount();
});
test("a submitted result arriving after input edit is preserved as recovery evidence", async () => {
  const done = deferred(); const h = harness({ client: () => done.promise }); const pending = action(h).props.onClick(); await flush();
  h.update({ input: sourceInput({ name: "Changed after submission" }), reviewed: null }); assert.equal(h.calls[0][3].aborted, true);
  done.resolve(result); await pending; h.render(); assert.ok(text(h.tree).includes(result.txHash)); assert.equal(action(h).props.disabled, true); h.unmount();
});
test("stable rerenders do not cancel the current review or trigger additional integrations", async () => {
  const h = harness({ client: async (_c, _p, review) => { assert.equal(await review(request(7)), false); throw Error("Cancelled"); } });
  const pending = action(h).props.onClick(); await flush(); h.render(); const current = dialog(h); h.render(); h.render();
  assert.equal(dialog(h).key, current.key); assert.equal(h.calls[0][3].aborted, false); assert.equal(h.imports.length, 1); assert.equal(h.calls.length, 1);
  current.props.onDecision(false); await pending; h.render(); h.unmount();
});
