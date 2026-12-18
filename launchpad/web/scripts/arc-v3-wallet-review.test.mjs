import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks, createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { encodeFunctionData, keccak256, parseAbi } from "viem";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith("/arcV3WalletReview.ts") && specifier.startsWith(".")) return nextResolve(`${specifier}.ts`, context);
  return nextResolve(specifier, context);
} });
const reviewModule = await import("../lib/arcV3WalletReview.ts");
const { createArcV3WalletReview: build, formatArcV3ReviewUnits: format } = reviewModule;
const { arcV3LauncherAbi } = await import("../lib/generated/arcV3Launcher.abi.ts");
const require = createRequire(import.meta.url);
const A = n => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
const H = n => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const USDC = "0x3600000000000000000000000000000000000000";
const approveAbi = parseAbi(["function approve(address,uint256) returns (bool)"]);
const policy = () => ({ schemaVersion: 1, chainId: 5042, reviewId: "offline-test-only", sourceSetHash: H(1), approvalRecordHash: H(2),
  pins: Object.fromEntries(Object.entries({ launcher: A(11), router: A(12), locker: A(13), library: A(14), factory: "0xf0db7b58379503491d857db50ac9ece64c653918", usdc: USDC }).map(([name, address]) => [name, { address, runtimeHash: keccak256("0x60006000") }])),
  ownership: { launcherOwner: A(21), lockerOwner: A(22) }, economics: { feeRecipient: A(23), tradeFeeBps: 10, tokenFeeBps: 10, creatorLpFeeBps: 5000, creationFeeUsdcRaw: "1250001" } });
const params = () => ({ name: "Exact Token", symbol: "ExT", metadataURI: "https://example.org/token", taxBps: 100, launchTaxBps: 200, launchTaxDuration: 600, lpMode: 0, lockDuration: 7776000, startMarketCapUsdc: 3000000000n, endMarketCapUsdc: 69000000000n });
function approval(extra = {}) { return { kind: "approval", account: A(30), to: USDC,
  data: encodeFunctionData({ abi: approveAbi, functionName: "approve", args: [A(11), 41250001n] }),
  gas: 50000n, maxFeePerGas: 1000000001n, maxPriorityFeePerGas: 1n,
  block: { number: 100n, hash: H(100), timestamp: 2000000000n }, expiresAt: 2000000180n, policy: policy(), ...extra }; }
function launch(extra = {}) { return approval({ kind: "launch", to: A(11), gas: 4000000n, quotedTokensOut: 1000000000000000000001n,
  data: encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "launch", args: [params(), 40000000n, 980000000000000000001n, 2000001200n] }), ...extra }); }

test("approval summary derives the exact spender/allowance from canonical calldata", () => {
  const r = build(approval()); assert.equal(r.approval.spender, A(11)); assert.equal(r.approval.allowanceUsdcRaw, "41250001");
  assert.equal(r.approval.action, "set-exact-allowance"); assert.equal(r.launch, null); assert.equal(r.value, "0");
  assert.equal(r.maximumNetworkFeeNativeRaw, "50000000050000"); assert.equal(r.account, A(30)); assert.equal(r.chainId, 5042);
});
test("zero allowance is a separate clear action, not a transfer or implied launch", () => {
  const r = build(approval({ data: encodeFunctionData({ abi: approveAbi, functionName: "approve", args: [A(11), 0n] }) }));
  assert.equal(r.approval.action, "clear-allowance"); assert.equal(r.approval.allowanceUsdcRaw, "0"); assert.equal(r.launch, null);
});
test("launch summary decodes exact identity, tax, custody, amounts and minimum", () => {
  const r = build(launch()); assert.equal(r.approval, null); assert.equal(r.launch.name, "Exact Token");
  assert.equal(r.launch.minimumTokensOutRaw, "980000000000000000001"); assert.equal(r.launch.openingBuyUsdcRaw, "40000000");
  assert.equal(r.launch.quotedTokensOutRaw, "1000000000000000000001"); assert.equal(r.launch.deadline, "2000001200");
  assert.equal(r.launch.lockDurationSeconds, 7776000); assert.equal(r.launch.launchTaxBps, 200); assert.equal(r.policy.creationFeeUsdcRaw, "1250001");
});
test("zero opening buy has no invented output protection", () => {
  const p = { ...params(), lpMode: 1, lockDuration: 0 };
  const r = build(launch({ quotedTokensOut: 0n, data: encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "launch", args: [p, 0n, 0n, 2000001200n] }) }));
  assert.equal(r.launch.minimumTokensOutRaw, "0"); assert.equal(r.launch.lpMode, "burn");
});
for (const [label, mutate] of [
  ["wrong spender", v => { v.data = encodeFunctionData({ abi: approveAbi, functionName: "approve", args: [A(99), 1n] }); }],
  ["wrong approval target", v => { v.to = A(11); }], ["zero account", v => { v.account = A(0); }],
  ["trailing calldata", v => { v.data += "00"; }], ["odd calldata", v => { v.data += "f"; }],
  ["approval gas over cap", v => { v.gas = 150001n; }], ["zero gas", v => { v.gas = 0n; }],
  ["zero maximum fee", v => { v.maxFeePerGas = 0n; }], ["tip over max", v => { v.maxPriorityFeePerGas = v.maxFeePerGas + 1n; }],
  ["fee product overflow", v => { v.maxFeePerGas = (1n << 256n) - 1n; }],
  ["stale expiry", v => { v.expiresAt = v.block.timestamp; }], ["too long expiry", v => { v.expiresAt += 1n; }],
  ["missing block hash", v => { v.block.hash = H(0); }], ["incorrect quote kind", v => { v.quotedTokensOut = 1n; }],
]) test(`wallet review rejects ${label}`, () => { const v = approval(); mutate(v); assert.throws(() => build(v)); });
test("launch wrong method/target/minimum cannot enter the confirmation", () => {
  assert.throws(() => build(launch({ to: USDC })));
  assert.throws(() => build(launch({ data: encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "wireRouter", args: [A(12)] }) })));
  assert.throws(() => build(launch({ quotedTokensOut: 1n })));
  assert.throws(() => build(launch({ data: encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "launch", args: [params(), 1n, 0n, 2000001200n] }) })));
});
test("review is detached, deeply immutable and fingerprints bind exact call and policy", () => {
  const a = approval(); const r = build(a); assert.ok(Object.isFrozen(r) && Object.isFrozen(r.approval) && Object.isFrozen(r.policy));
  assert.equal(r.fingerprintIsAuthorization, false); a.policy.economics.tradeFeeBps = 20; assert.equal(r.policy.tradeFeeBps, 10);
  for (const changed of [approval({ account: A(31) }), approval({ gas: 50001n }), approval({ expiresAt: 2000000179n }), a]) assert.notEqual(build(changed).fingerprint, r.fingerprint);
});
test("amount display preserves all 6/18 decimals, dust and uint256 values", () => {
  assert.equal(format("41250001", 6), "41.250001"); assert.equal(format("1", 18), "0.000000000000000001");
  assert.equal(format("50000000050000", 18), "0.00005000000005"); assert.equal(format("0", 6), "0");
  const max = ((1n << 256n) - 1n).toString(); assert.match(format(max, 18), /\.584007913129639935$/);
  for (const raw of ["01", "-1", "1.1", "1e6", "", (1n << 256n).toString()]) assert.throws(() => format(raw, 6));
});

// Actual TSX, deterministic hook transitions. Browser hydration/focus is checked separately.
const uiPath = fileURLToPath(new URL("../components/arc/ArcV3WalletReview.tsx", import.meta.url));
const compiled = ts.transpileModule(readFileSync(uiPath, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
function ui(react = React, clock = Date) {
  const mod = { exports: {} };
  const localRequire = id => id === "react" ? react : id === "@/lib/arcV3WalletReview" ? reviewModule : require(id);
  vm.runInThisContext(`(function(require,module,exports,Date){${compiled}\n})`, { filename: uiPath })(localRequire, mod, mod.exports, clock);
  return mod.exports;
}
function hook() {
  const slots = []; let cursor = 0; let effects = []; let clock = 2000000000000; let result;
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!slots[i]) slots[i] = { value: typeof initial === "function" ? initial() : initial }; return [slots[i].value, value => { slots[i].value = typeof value === "function" ? value(slots[i].value) : value; }]; },
    useRef(initial) { const i = cursor++; if (!slots[i]) slots[i] = { current: initial }; return slots[i]; },
    useCallback(callback) { cursor++; return callback; },
    useEffect(callback, deps) { const i = cursor++; if (!slots[i] || deps.some((d, j) => d !== slots[i].deps[j])) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: callback() }; }); },
  };
  const { useArcV3WalletReview: testedHook } = ui(react, { now: () => clock });
  const h = { render() { cursor = 0; result = testedHook(); const work = effects; effects = []; work.forEach(run => run()); return result; },
    get value() { return result; }, setNow(seconds) { clock = seconds * 1000; }, unmount() { slots.forEach(s => s?.cleanup?.()); } };
  h.render(); return h;
}
test("no mount side effects or automatic confirmation; each exact call waits for a decision", async () => {
  const h = hook(); assert.equal(h.value.dialog, null);
  const request = build(approval()); let resolved = false; const promise = h.value.review(request).then(value => { resolved = true; return value; });
  h.render(); await Promise.resolve(); assert.equal(resolved, false); assert.equal(h.value.dialog.props.request, request);
  h.value.dialog.props.onDecision(true); assert.equal(await promise, true); h.render(); assert.equal(h.value.dialog, null); h.unmount();
});
test("cancel, expired click and unmount resolve false, never proceed", async () => {
  for (const action of ["cancel", "expire", "unmount"]) {
    const h = hook(); const p = h.value.review(build(approval())); h.render();
    if (action === "cancel") h.value.cancel();
    if (action === "expire") { h.setNow(2000000180); h.value.dialog.props.onDecision(true); }
    if (action === "unmount") h.unmount();
    assert.equal(await p, false, action); h.unmount();
  }
});
test("concurrent review request is rejected without replacing the displayed transaction", async () => {
  const h = hook(); const first = build(approval()); const p = h.value.review(first); h.render();
  assert.equal(await h.value.review(build(launch())), false); h.render(); assert.equal(h.value.dialog.props.request, first);
  h.value.cancel(); assert.equal(await p, false); h.unmount();
});
test("old dialog decision cannot accept a later different call", async () => {
  const h = hook(); const p = h.value.review(build(approval())); h.render(); const old = h.value.dialog.props.onDecision;
  old(false); assert.equal(await p, false); h.render();
  const next = build(launch()); const second = h.value.review(next); h.render(); old(true); h.render();
  assert.equal(h.value.dialog.props.request, next); h.value.cancel(); assert.equal(await second, false); h.unmount();
});
test("an identical retried call still requires its own fresh dialog decision", async () => {
  const h = hook(); const request = build(approval()); const first = h.value.review(request); h.render(); const old = h.value.dialog.props.onDecision;
  old(false); assert.equal(await first, false); h.render(); let resolved = false;
  const second = h.value.review(request).then(value => { resolved = true; return value; }); h.render(); old(true);
  await Promise.resolve(); assert.equal(resolved, false); h.value.cancel(); assert.equal(await second, false); h.unmount();
});
test("expired or unmounted request cannot install a new confirmation", async () => {
  const h = hook(); h.setNow(2000000180); assert.equal(await h.value.review(build(approval())), false); h.unmount();
  h.setNow(2000000000); assert.equal(await h.value.review(build(approval())), false);
});
test("actual dialog markup has exact amounts and calldata, accessible labels, no signing", () => {
  const { ArcV3WalletReviewDialog } = ui(); let decisions = 0;
  const html = renderToStaticMarkup(React.createElement(ArcV3WalletReviewDialog, { request: build(launch()), onDecision() { decisions++; } }));
  assert.equal(decisions, 0); assert.match(html, /role="dialog"/); assert.match(html, /aria-modal="true"/);
  assert.match(html, /980\.000000000000000001/); assert.match(html, /1\.250001 USDC/); assert.match(html, /Nothing is signed here/);
  assert.match(html, /aria-label="Exact Arc wallet calldata"/); assert.match(html, /readonly=""/); assert.doesNotMatch(html, /<form|type="password"/);
});
