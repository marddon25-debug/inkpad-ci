// STARKPad bonding-curve launches, offline: the TS curve math against pump.fun's own vectors (the
// same ones the Cairo tests hold), the re-priced default (~$4k open, ~$59k graduation), calldata
// layouts the contract decodes, the community merkle tree (leaf checked against the CONTRACT's own
// `leaf` view on a mainnet fork), and the 200-wallet limits. Fork e2e: starknet-fork-curve*.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const M = await import("../lib/starknet/curvePad.ts");
const K = await import("../lib/starknet/curveMerkle.ts");
const ROOT = new URL("..", import.meta.url).pathname;
const read = (p) => fs.readFileSync(ROOT + p, "utf8");

test("curve math = pump.fun to the unit (the Cairo vectors)", () => {
  const c = { virtualQuoteReserves: 30000000000n, virtualTokenReserves: 1073000000000000n, realTokenReserves: 793100000000000n, realQuoteReserves: 30000000000n, tokenTotalSupply: M.TOTAL_SUPPLY, complete: false, migrated: false };
  const f = { protocolBps: 95, creatorBps: 30, premiumBps: 0 };
  assert.equal(M.buyBreakdown(c, 1n, f).total, 3n);
  assert.equal(M.buyBreakdown(c, 1000000n, f).total, 30n);
  assert.equal(M.buyBreakdown(c, 123456789012n, f).total, 3495278n);
  assert.equal(M.buyBreakdown(c, 10000000000000n, f).total, 285747885n);
  assert.equal(M.buyBreakdown(c, 793100000000000n, f).total, 86067926047n);
  assert.equal(M.sellBreakdown(c, 1000000n, f).net, 25n);
  assert.equal(M.sellBreakdown(c, 10000000000000n, f).net, 273545706n);
  const b = M.buyExactInBreakdown(c, 5000000000n, f);
  assert.ok(b.total <= 5000000000n && b.tokens > 0n);
});

test("re-priced default: ~$4k opening, ~$59k graduation at the reference STRK price; floor ~$1k", () => {
  const p = M.CURVE.referenceStrkUsd;
  const d = M.capsFor(BigInt(M.CURVE.defaultVirtualQuote));
  assert.ok(Math.abs(d.openQuote * p - 4000) < 100, `open ${d.openQuote * p}`);
  assert.ok(Math.abs(d.gradQuote * p - 58_900) < 1000, `grad ${d.gradQuote * p}`);
  assert.ok(Math.abs(d.raiseQuote - 138_842) < 1, `raise ${d.raiseQuote}`);
  const fl = M.capsFor(BigInt(M.CURVE.virtualQuoteFloor));
  assert.ok(Math.abs(fl.openQuote * p - 1000) < 30, `floor open ${fl.openQuote * p}`);
  // graduation price = the curve's last price (pump.fun continuity)
  const raise = M.graduationRaise(BigInt(M.CURVE.defaultVirtualQuote));
  const end = Number(BigInt(M.CURVE.defaultVirtualQuote) + raise) / Number(M.INITIAL_VIRTUAL_TOKEN_RESERVES - M.INITIAL_REAL_TOKEN_RESERVES);
  const pool = Number(raise) / Number(M.MIGRATION_TOKEN_RESERVE);
  assert.ok(Math.abs(end / pool - 1) < 1e-3);
});

test("one config file: deployed fields empty until deploy-curve.mjs fills them; predicted from the build", () => {
  const j = JSON.parse(read("lib/starknet/curvePad.json"));
  for (const k of ["pad", "padClass", "tokenClass", "deployBlock", "predicted", "owner", "virtualQuoteFloor", "defaultVirtualQuote"]) assert.ok(k in j, k);
  assert.match(j.predicted.pad, /^0x[0-9a-f]{64}$/);
  assert.equal(M.CURVE.pad, j.pad || j.predicted.pad);
  assert.equal(M.CURVE.deployed, !!j.pad);
});

test("calldata layouts the contract decodes", () => {
  const cd = M.createCalldata({ name: "A", symbol: "B", metadataUri: "", quote: "0x1", salt: "0x2", virtualQuote: 5n, launchFeeBps: 1, launchFeeWindow: 2, maxBuyBps: 3, maxBuyWindow: 4, allowlistWindow: 5, terms: { protocolFeeBps: 100, creatorFeeBps: 30, lpCreatorShareBps: 8000 }, allowlist: ["0x9"] });
  // 3 ByteArrays ([0 words, pending, len] for a 1-char or empty string) + quote, salt, u256, 5 options, 3 terms, span(1)
  assert.equal(cd.length, 3 + 3 + 3 + 2 + 2 + 5 + 3 + 2);
  assert.deepEqual(cd.slice(-2), ["0x1", "0x9"]);
  const bc = M.bundleCall("0xa", "0xb", [{ to: "0xc", quoteIn: 7n, minOut: 6n }, { to: "0xd", quoteIn: 8n, minOut: 0n }]);
  assert.equal(bc.entry_point, "buy_exact_in_bundle");
  assert.deepEqual(bc.calldata, ["0xb", "0x2", "0xc", "0x7", "0x0", "0x6", "0x0", "0xd", "0x8", "0x0", "0x0", "0x0"]);
});

test("community merkle: leaf = the contract's (fork-verified), every proof reaches the root", () => {
  // pad.leaf(token=0x1, epoch=1, holder=0x2, weight=3) read from the deployed pad on a mainnet fork
  assert.equal(K.communityLeaf("0x1", 1, "0x2", 3n), "0x15714b93a27ba7229472f9265c40c8d38952176456114854922779430200cdb");
  for (const n of [1, 2, 3, 7, 200]) {
    const leaves = Array.from({ length: n }, (_, i) => K.communityLeaf("0xabc", 2, "0x" + (i + 1).toString(16), BigInt(i + 5)));
    const { root, proofs } = K.merkle(leaves);
    leaves.forEach((l, i) => assert.equal(K.rootOf(l, proofs[i]), root, `n=${n} i=${i}`));
    assert.ok(proofs.every((p) => p.length <= 8));
  }
  // a leaf of another epoch / weight never proves
  const { root, proofs } = K.merkle([K.communityLeaf("0xabc", 1, "0x1", 5n), K.communityLeaf("0xabc", 1, "0x2", 6n)]);
  assert.notEqual(K.rootOf(K.communityLeaf("0xabc", 2, "0x1", 5n), proofs[0]), root);
  assert.notEqual(K.rootOf(K.communityLeaf("0xabc", 1, "0x1", 6n), proofs[0]), root);
});

test("bundles of 200 wallets: limits and measured per-transaction capacity", () => {
  assert.equal(M.MAX_BUNDLE_WALLETS, 200);
  assert.equal(M.PAD_MAX_BUNDLE, 200);
  assert.equal(M.CURVE_BUNDLE_PER_TX, 200); // measured: create + dev + 200 = 302M L2 gas, 414 events, 1,046 felts
  assert.ok(M.EKUBO_BUNDLE_PER_TX <= 29); // measured: Argent's 300-felt echo fits 29 swap+payouts, not 30
  assert.match(read("cairo/starkpad_curve/src/curve_pad.cairo"), /pub const MAX_BUNDLE: u32 = 200;/);
  assert.match(read("lib/server/starknet/launch.ts"), /export const MAX_ALLOCATIONS = 200;/);
  // the exact projection the editor shows: sequential, each buy meets the curve the last left
  const s = M.initialCurve(BigInt(M.CURVE.defaultVirtualQuote));
  const fees = { protocolBps: 100, creatorBps: 30, premiumBps: 0 };
  let c = s, prev = 0n, total = 0n;
  for (let i = 0; i < 200; i++) {
    const b = M.buyExactInBreakdown(c, 20n * 10n ** 18n, fees);
    if (prev) assert.ok(b.tokens < prev);
    prev = b.tokens;
    total += b.tokens;
    c = M.afterBuy(c, b);
  }
  assert.ok(Number((total * 10_000n) / M.TOTAL_SUPPLY) / 100 < M.MAX_OPENING_PCT);
});

test("the platform-owner disclosure is shown before signing, and the curve mode hides until the pad is live", () => {
  // (2026-12-07 launch-ux pass: one "Heads up" line in the cost box; the Simple mode shows from the first paint and
  // is disabled, with Pro shown, when the pad is not live)
  const cl = read("components/starknet/curve/CurveLaunch.tsx");
  assert.match(cl, /STARKPad can move this token&apos;s creator fees/);
  assert.ok(cl.indexOf("STARKPad can move this token&apos;s creator fees") < cl.indexOf("onClick={launch}"));
  const lm = read("components/starknet/curve/LaunchModes.tsx");
  assert.match(lm, /const notLive = !!q\.data && !q\.data\.live;/);
  assert.match(lm, /const shown: Mode = notLive \? "direct" : mode;/);
  assert.match(lm, /disabled=\{k === "curve" && notLive\}/);
});
