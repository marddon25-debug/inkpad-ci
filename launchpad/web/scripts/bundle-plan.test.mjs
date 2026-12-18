import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BUNDLE_WALLETS, planBundle, describePlan, parseAmount, formatAmount, evenSplit, randomSplit, parseBundleList,
  supplyShares, withSlippage, runBundleChunks, initialProgress, walletStatuses, maxBuyProblem, bundleCsv,
} from '../lib/bundle/plan.ts';

const evm = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
const addr = (i) => '0x' + i.toString(16).padStart(40, '0');

test('200 wallets: launch legs first, then full chunks, every index exactly once', () => {
  const p = planBundle(200, { atLaunch: 50, perChunk: 60 });
  assert.equal(p.launch.length, 50);
  assert.deepEqual(p.chunks.map((c) => c.length), [60, 60, 30]);
  const all = [...p.launch, ...p.chunks.flat()];
  assert.deepEqual(all, Array.from({ length: 200 }, (_, i) => i));
  assert.match(describePlan(p), /50 in the launch transaction \+ 3 follow-up transactions \(60, 60, 30\)/);
});
test('no atomic legs (post-launch bulk buy) and fewer wallets than the launch capacity', () => {
  assert.deepEqual(planBundle(7, { atLaunch: 0, perChunk: 3 }).chunks, [[0, 1, 2], [3, 4, 5], [6]]);
  assert.deepEqual(planBundle(7, { atLaunch: 25, perChunk: 3 }), { launch: [0, 1, 2, 3, 4, 5, 6], chunks: [] });
  assert.deepEqual(planBundle(0, { atLaunch: 0, perChunk: 3 }), { launch: [], chunks: [] });
});
test('limits refused', () => {
  assert.throws(() => planBundle(MAX_BUNDLE_WALLETS + 1, { atLaunch: 0, perChunk: 10 }), /At most 200/);
  assert.throws(() => planBundle(5, { atLaunch: 2, perChunk: 0 }), /cannot send follow-up/);
});
test('amounts are exact', () => {
  assert.equal(parseAmount('1.5', 18), 1_500_000_000_000_000_000n);
  assert.equal(parseAmount('.5', 9), 500_000_000n);
  assert.equal(parseAmount('0.0000001', 7), 1n);
  for (const bad of ['', '-1', '1e3', '1,5', 'abc', '0.00000001']) assert.equal(parseAmount(bad, 7), null, bad);
  assert.equal(formatAmount(1_500_000_000n, 9), '1.5');
  assert.equal(formatAmount(1n, 18, 4), '0');
});
test('even split sums exactly; random split stays in range and is seeded', () => {
  const parts = evenSplit(1000n, 7);
  assert.equal(parts.reduce((a, b) => a + b, 0n), 1000n);
  assert.ok(parts.every((p) => p === 142n || p === 143n));
  const r1 = randomSplit(200, 10n, 1000n, 42);
  assert.deepEqual(r1, randomSplit(200, 10n, 1000n, 42));
  assert.ok(r1.every((v) => v >= 10n && v <= 1000n));
  assert.notDeepEqual(r1, randomSplit(200, 10n, 1000n, 43));
});
test('CSV: header, amounts, duplicates, bad lines, the 200 cap', () => {
  const text = ['address,amount', `${addr(1)},0.5`, `${addr(2)}`, `${addr(1).toUpperCase().replace('0X', '0x')},1`, 'nope,1', `${addr(3)};abc`].join('\n');
  const r = parseBundleList(text, evm, 18);
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].amount, 500_000_000_000_000_000n);
  assert.equal(r.rows[1].amount, null);
  assert.equal(r.duplicates, 1);
  assert.equal(r.errors.length, 2);
  const many = Array.from({ length: 205 }, (_, i) => addr(i + 1)).join('\n');
  const m = parseBundleList(many, evm, 18);
  assert.equal(m.rows.length, 200);
  assert.match(m.errors[0], /at most 200/);
  assert.match(bundleCsv([{ address: addr(1), amount: 5n, secret: 'k' }], 0, true), /address,amount,secret\n0x0+1,5,k\n/);
});
test('shares and slippage', () => {
  const s = supplyShares([10n, 30n], 1000n);
  assert.deepEqual(s.pct, [1, 3]);
  assert.equal(s.totalPct, 4);
  assert.equal(withSlippage(10_000n, 100), 9_900n);
  assert.equal(withSlippage(1n, 100), 1n);
  assert.equal(withSlippage(0n, 100), 0n);
});
test('a failed chunk stops the run: nothing after it is signed', async () => {
  const plan = planBundle(10, { atLaunch: 2, perChunk: 3 });
  const prog = initialProgress(plan, true);
  const calls = [];
  const updates = [];
  const res = await runBundleChunks(prog, async (c) => {
    calls.push(c.index);
    if (c.index === 2) throw new Error('reverted: Slippage');
    return { tx: `tx${c.index}`, received: c.wallets.map(() => 1n) };
  }, (p) => updates.push(p));
  assert.equal(res.ok, false);
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(res.progress.map((c) => c.status), ['done', 'done', 'failed', 'not-sent']);
  const ws = walletStatuses(10, res.progress);
  assert.deepEqual(ws, ['filled', 'filled', 'filled', 'filled', 'filled', 'failed', 'failed', 'failed', 'not-sent', 'not-sent']);
  assert.ok(updates.length >= 4);
});
test('max-buy: one non-exempt transaction cannot spread past the cap', () => {
  assert.equal(maxBuyProblem([5n, 5n], 9n, false) !== null, true);
  assert.equal(maxBuyProblem([5n, 4n], 9n, false), null);
  assert.equal(maxBuyProblem([500n], 9n, true), null);
  assert.equal(maxBuyProblem([500n], null, false), null);
});

test('parseBundleList reads "1,000"-style amounts as one number, like the tools (audit 2026-11-02 bundle-tools-6)', () => {
  const evm = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
  const r = parseBundleList(`0x${'11'.repeat(20)}, 1,000\n0x${'22'.repeat(20)}\t2,500.50\n0x${'33'.repeat(20)}, 7\n0x${'44'.repeat(20)}, 1,234,567`, evm, 18);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.rows.map((x) => x.amount), [1000n * 10n ** 18n, 25005n * 10n ** 17n, 7n * 10n ** 18n, 1234567n * 10n ** 18n]);
});
