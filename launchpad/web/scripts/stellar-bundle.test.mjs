// lib/stellar/bundle.ts: the Stellar bundle capacity (measured in pad/src/test.rs and on testnet)
// and the leg quoting the launch form / bulk buy use for projections and per-leg minimums.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const b = await import("../lib/stellar/bundle.ts");
const c = await import("../lib/stellar/curve.ts");
const p = await import("../lib/bundle/plan.ts");
const { ONE } = c;
const PAD = "CASYFQLNAZOJTUKDYXNUC6TMIUYW37OVQ6FSAGKQUUMFHUIXN2TGFWLX";
const G = "GA6HPGT4ZRFQGXWSXZGXTOURKGTSJ4PRWOGRYX64VODYBDIGVNRABEMK";

test("capacity: 200 wallets = launch tx (16) + 10 follow-ups of <= 19; post-launch = 11 txs", () => {
  const cap = b.STELLAR_BUNDLE_CAPACITY;
  const launch = p.planBundle(200, cap);
  assert.equal(launch.launch.length, 16);
  assert.deepEqual(launch.chunks.map((x) => x.length), [19, 19, 19, 19, 19, 19, 19, 19, 19, 13]);
  const bulk = p.planBundle(200, { atLaunch: 0, perChunk: cap.perChunk });
  assert.equal(bulk.chunks.length, 11);
  // contract events bind (16,384 B/tx): measured ~692 B per leg + ~490 B per bundle_buy
  // (pad/src/test.rs: 22 legs = 15,716 B fits, 23 = 16,408 B does not); >= 15% headroom kept
  const bytes = (n) => 490 + 692 * n;
  assert.ok(bytes(cap.perChunk) <= 0.85 * 16_384);
  assert.ok(bytes(b.STELLAR_BUNDLE_MEASURED_MAX.perChunk) <= 16_384 && bytes(b.STELLAR_BUNDLE_MEASURED_MAX.perChunk + 1) > 16_384);
  assert.ok(cap.atLaunch < b.STELLAR_BUNDLE_MEASURED_MAX.atLaunch && cap.perChunk < b.STELLAR_BUNDLE_MEASURED_MAX.perChunk);
});

test("legs are quoted one after another, exactly as sequential buys", () => {
  const m = c.freshCurve(23_000n * ONE, 100n);
  const amounts = [ONE / 2n, 3n * ONE, 40n * ONE, ONE / 10n, 7n * ONE];
  const q = b.quoteLegs(m, amounts);
  let st = m;
  amounts.forEach((x, i) => {
    const one = c.quoteBuy(st, x);
    assert.equal(q.tokens[i], one.tokensOut);
    assert.equal(q.spent[i], x);
    st = c.applyBuy(st, one);
  });
  assert.deepEqual(q.after, st);
  assert.equal(q.graduatesAt, null);
  // later legs get fewer tokens for the same XLM (the curve moved)
  const same = b.quoteLegs(m, [ONE, ONE, ONE]).tokens;
  assert.ok(same[0] > same[1] && same[1] > same[2]);
});

test("launch quotes run the dev buy first, then the legs on the fresh curve", () => {
  const v = 23_000n * ONE;
  const q = b.launchBundleQuotes(v, 100n, 10n * ONE, [ONE, 2n * ONE]);
  const dev = c.quoteBuy(c.freshCurve(v, 100n), 10n * ONE);
  assert.equal(q.devTokens, dev.tokensOut);
  const after = c.applyBuy(c.freshCurve(v, 100n), dev);
  assert.deepEqual(q.tokens, b.quoteLegs(after, [ONE, 2n * ONE]).tokens);
  assert.equal(b.launchBundleQuotes(v, 100n, 0n, [ONE]).devTokens, 0n);
});

test("a bundle never completes the curve; zero-token legs are refused", () => {
  const m = c.freshCurve(5_500n * ONE, 100n);
  const need = c.xlmToGraduate(m);
  const q = b.quoteLegs(m, [ONE, need, ONE]);
  assert.equal(q.graduatesAt, 1);
  assert.equal(q.tokens.length, 2);
  assert.match(b.bundleProblem(q, 3), /Wallet 2 of 3 would buy the rest of the curve/);
  assert.equal(b.bundleProblem(b.quoteLegs(m, [ONE, ONE]), 2), null);
  const lq = b.launchBundleQuotes(5_500n * ONE, 100n, need + ONE, [ONE]);
  assert.match(b.bundleProblem(lq, 1), /opening buy alone/);
  assert.match(b.bundleProblem({ tokens: [5n, 0n], spent: [1n, 1n], after: m, graduatesAt: null }, 2), /Wallet 2's amount is too small/);
});

test("recipients: G or C, never the pad or the guarded pool", () => {
  assert.equal(b.recipientProblem(G, PAD), null);
  assert.equal(b.recipientProblem(PAD.replace(/^C/, "C"), "CB" + "A".repeat(54)), null);
  assert.match(b.recipientProblem(PAD, PAD), /pad itself/);
  assert.match(b.recipientProblem(G, PAD, G), /pool/);
  assert.match(b.recipientProblem("M" + "A".repeat(68), PAD), /not a Stellar account/);
  assert.match(b.recipientProblem("0xabc", PAD), /not a Stellar account/);
});

test("per-leg minimums: the shared withSlippage, never below 1 unit", () => {
  const q = b.quoteLegs(c.freshCurve(23_000n * ONE, 100n), [ONE, 2n * ONE]);
  const mins = q.tokens.map((t) => p.withSlippage(t, 100));
  mins.forEach((x, i) => assert.equal(x, (q.tokens[i] * 9_900n) / 10_000n));
});
