// lib/tron/bundle.ts: Tron's 200-wallet bundle plan (measured capacity), leg quotes, the launch /
// follow-up calls, the bundler feature gate and the receipt read-back.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const b = await import("../lib/tron/bundle.ts");
const { planBundle, describePlan, withSlippage } = await import("../lib/bundle/plan.ts");
const { freshCurve, quoteBuy } = await import("../lib/tron/curve.ts");
const { isTronAddress, tronToEvm, hexToTron } = await import("../lib/tron/address.ts");
const viem = await import("viem");
const { decodeFunctionData, encodeAbiParameters, encodeEventTopics } = viem;
const { privateKeyToAddress } = await import("viem/accounts");
const { launchBundlerAbi } = await import("../lib/tron/abi/launchBundler.ts");
const { tronLaunchpadAbi } = await import("../lib/tron/abi/tronLaunchpad.ts");
const { tronLaunchTokenAbi } = await import("../lib/tron/abi/tronLaunchToken.ts");

const TRX = 1_000_000n;
const W = (i) => hexToTron(`0x${(i + 1).toString(16).padStart(40, "0")}`);

test("200 wallets: launch tx (50, the pad's cap) + 6 follow-ups of 25; post-launch 200 = 8 txs", () => {
  assert.deepEqual(b.TRON_BUNDLE_CAPACITY, { atLaunch: 50, perChunk: 25 });
  const p = planBundle(200, b.TRON_BUNDLE_CAPACITY);
  assert.equal(p.launch.length, 50);
  assert.deepEqual(p.chunks.map((c) => c.length), [25, 25, 25, 25, 25, 25]);
  assert.equal(describePlan(p), "50 in the launch transaction + 6 follow-up transactions (25, 25, 25, 25, 25, 25)");
  const post = planBundle(200, { atLaunch: 0, perChunk: b.TRON_BUNDLE_CAPACITY.perChunk });
  assert.equal(post.launch.length, 0);
  assert.equal(post.chunks.length, 8);
  // a bundler without bundleBuyCurveMin: only what fits the launch tx
  assert.equal(planBundle(50, b.TRON_LAUNCH_ONLY_CAPACITY).chunks.length, 0);
  assert.throws(() => planBundle(51, b.TRON_LAUNCH_ONLY_CAPACITY), /cannot send follow-up/);
});

test("measured energy model stays under the fee-limit cap with 1.5x margin", () => {
  assert.equal(b.launchEnergy(50), 736_343 + 90_000 * 50);
  assert.ok(b.launchEnergy(50) >= 5_135_752, "covers the measured 50-leg taxed launch");
  assert.ok(b.chunkEnergy(25) >= 3_760_865, "covers the measured 25-leg chunk (fresh curve)");
  for (const e of [b.launchEnergy(50), b.chunkEnergy(25)]) assert.ok(BigInt(e) * 100n * 3n / 2n < b.BUNDLE_FEE_CAP_SUN);
  assert.equal(b.chunkEnergy(0), 0);
});

test("quoteLegs walks the curve leg by leg, exactly as sequential quoteBuy", () => {
  const s = freshCurve(15_000n * TRX);
  const amounts = [10n * TRX, 25n * TRX + 1n, 7n * TRX];
  const q = b.quoteLegs(s, amounts, 100, 200);
  let cur = s;
  amounts.forEach((a, i) => {
    const r = quoteBuy(cur, a, 100, 200);
    assert.equal(q.tokens[i], r.tokensOutNet);
    assert.equal(q.spent[i], r.baseSpent);
    cur = r.next;
  });
  assert.equal(q.next.virtualBase, cur.virtualBase);
  assert.ok(q.tokens[0] > q.tokens[2], "later legs pay more per token");
  assert.equal(q.graduatesAt, -1);
});

test("quoteLegs: the graduating leg is reported; a leg after it is refused", () => {
  const s = freshCurve(15_000n * TRX);
  const q = b.quoteLegs(s, [1_000n * TRX, 100_000n * TRX], 100, 0);
  assert.equal(q.graduatesAt, 1);
  assert.ok(q.spent[1] < 100_000n * TRX, "the clamp spends less");
  assert.throws(() => b.quoteLegs(s, [100_000n * TRX, 1n * TRX], 100, 0), /Wallet 2 would buy after the curve has graduated/);
});

test("tronBurner: a real secp256k1 key and its T-address", () => {
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    const w = b.tronBurner();
    assert.ok(isTronAddress(w.address));
    assert.match(w.secret, /^[0-9a-f]{64}$/);
    assert.equal(tronToEvm(w.address), privateKeyToAddress(`0x${w.secret}`).toLowerCase());
    seen.add(w.address);
  }
  assert.equal(seen.size, 5);
});

const input = { name: "Bundle", symbol: "BNDL", metadataURI: "ipfs://x", mode: 1, category: 0, taxBps: 0, lpMode: 1, launchTaxBps: 0, launchTaxDuration: 0, lockDuration: 7_776_000 };

test("launchBundleCall: launchAndBuyTrx on the default curve, the Curve variant otherwise; at most 50", () => {
  const recipients = Array.from({ length: 50 }, (_, i) => W(i));
  const amounts = recipients.map((_, i) => 10n * TRX + BigInt(i));
  const o = { virtualBase: 15_000n * TRX, defaultVirtualBase: 15_000n * TRX, creationFee: 5n * TRX, recipients, amounts, deadline: 999n };
  const c = b.launchBundleCall(input, o);
  assert.equal(c.functionName, "launchAndBuyTrx");
  assert.equal(c.callValue, 5n * TRX + amounts.reduce((x, y) => x + y, 0n));
  const d = decodeFunctionData({ abi: tronLaunchpadAbi, data: c.call.data });
  assert.equal(d.args[1].length, 50);
  assert.equal(d.args[1][7].toLowerCase(), tronToEvm(W(7)));
  assert.deepEqual(d.args[2], amounts);
  assert.equal(b.launchBundleCall(input, { ...o, virtualBase: 20_000n * TRX }).functionName, "launchCurveAndBuyTrx");
  assert.throws(() => b.launchBundleCall(input, { ...o, recipients: [...recipients, W(50)], amounts: [...amounts, 1n] }), /at most 50/);
  assert.throws(() => b.launchBundleCall(input, { ...o, amounts: amounts.map((a, i) => (i === 3 ? 0n : a)) }), /above zero/);
});

test("chunkCall: bundleBuyCurveMin with one floor per leg, value = legs + the app fee (0.3%)", async () => {
  const { APP_SWAP_FEE_BPS, appFeeOf } = await import("../lib/appFee.ts");
  // One rate: the app's 0.3%, also on this pad's own tokens (bundles are not curve trades).
  assert.equal(APP_SWAP_FEE_BPS, 30);
  assert.equal(b.TRON_BUNDLE_FEE_BPS, APP_SWAP_FEE_BPS);
  assert.equal(b.TRON_OWN_TOKEN_BUNDLE_FEE_BPS, APP_SWAP_FEE_BPS);
  const r = [W(1), W(2)];
  const a = [10n * TRX, 20n * TRX];
  const q = b.quoteLegs(freshCurve(15_000n * TRX), a, 100, 0);
  const mins = q.tokens.map((t) => withSlippage(t, 300));
  const c = b.chunkCall(W(99), r, a, mins, b.TRON_BUNDLE_FEE_BPS, 1234n);
  assert.equal(c.call.signature, "bundleBuyCurveMin(address,address[],uint256[],uint256[],uint16,uint256)");
  assert.equal(c.callValue, 30n * TRX + appFeeOf(30n * TRX));
  assert.equal(c.callValue, 30n * TRX + 90_000n);
  const d = decodeFunctionData({ abi: launchBundlerAbi, data: c.call.data });
  assert.deepEqual(d.args[3], mins);
  assert.equal(d.args[4], 30);
  // the bundler's own arithmetic (maxFee = total * feeBps / 10000, require msg.value >= total + maxFee)
  const total = a.reduce((x, y) => x + y, 0n);
  assert.equal(c.callValue, total + (total * 30n) / 10_000n);
  // an odd total rounds the fee down, exactly as the contract does
  const odd = b.chunkCall(W(99), [W(1)], [3_333_333n], [1n], b.TRON_BUNDLE_FEE_BPS, 1n);
  assert.equal(odd.callValue, 3_333_333n + 9_999n);
  assert.throws(() => b.chunkCall(W(99), [W(1)], [1n], [1n], 501, 1n), /out of the bundler's range/);
  assert.throws(() => b.chunkCall(W(99), r, a, [1n, 0n], 100, 1n), /minimum above zero/);
  assert.throws(() => b.chunkCall(W(99), r, a, [1n], 100, 1n), /one amount and one minimum/);
});

test("bundler gate: the compiled Tron bundler dispatches bundleBuyCurveMin", () => {
  const { toFunctionSelector } = viem;
  assert.equal(b.BUNDLE_MIN_SELECTOR, toFunctionSelector(launchBundlerAbi.find((x) => x.name === "bundleBuyCurveMin")));
  const art = new URL("../../contracts/tron/out-tvm/LaunchBundler.sol/LaunchBundler.json", import.meta.url);
  if (existsSync(art)) {
    const j = JSON.parse(readFileSync(art, "utf8"));
    assert.ok(b.codeHasSelector(j.deployedBytecode.object, b.BUNDLE_MIN_SELECTOR), "new bundler has it");
    assert.ok(b.codeHasSelector(j.bytecode.object, b.BUNDLE_MIN_SELECTOR), "creation code too (what getcontract returns)");
  }
  assert.equal(b.codeHasSelector("0x6080604052", b.BUNDLE_MIN_SELECTOR), false);
  assert.equal(b.codeHasSelector("", b.BUNDLE_MIN_SELECTOR), false);
});

test("chunkReceived reads bundler -> recipient Transfer logs, in recipient order", () => {
  const token = W(500), bundler = W(501), other = W(502);
  const log = (from, to, value) => ({
    address: token,
    topics: encodeEventTopics({ abi: tronLaunchTokenAbi, eventName: "Transfer", args: { from: tronToEvm(from), to: tronToEvm(to) } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });
  const logs = [log(other, bundler, 999n), log(bundler, W(2), 5n), log(bundler, W(1), 7n), { address: W(600), topics: [], data: "0x" }];
  assert.deepEqual(b.chunkReceived(logs, token, bundler, [W(1), W(2), W(3)]), [7n, 5n, 0n]);
});

test("explainBundleError: the bundler's reverts as sentences", () => {
  assert.match(b.explainBundleError("maxbuy-tx"), /max-buy window is open/);
  assert.match(b.explainBundleError("floor0"), /minimum above zero/);
  assert.match(b.explainBundleError("min"), /less than its minimum/);
  assert.match(b.explainBundleError("class org.tron.core.vm.program.Program$OutOfTimeException : CPU timeout for 'JUMPDEST'"), /CPU time/);
  assert.equal(b.explainBundleError("something else"), "something else");
});
