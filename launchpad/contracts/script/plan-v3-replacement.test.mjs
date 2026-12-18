import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { parseArgs, validateDeployment, assertForkIdentity, stopChild } from './plan-v3-replacement.mjs';
const first = '0x0000000000000000000000000000000000000001';
const second = '0x0000000000000000000000000000000000000002';
const valid = () => ({ chainId: 56, feeTier: 2500, baseSymbol: 'WBNB', baseDecimals: 18,
  contracts: { factory: first, weth: second }, quotes: [{ address: first, decimals: 18 }] });

test('requires explicit proposed owner and treasury', () => {
  assert.deepEqual(parseArgs(['bsc-mainnet', '--owner', first, '--treasury', second]), { chain: 'bsc-mainnet', owner: first, treasury: second });
  assert.throws(() => parseArgs(['bsc-mainnet']));
  assert.throws(() => parseArgs(['bsc-mainnet', '--owner', first]));
});
test('does not accept key, broadcast, unknown chains, or path traversal options', () => {
  for (const chain of ['../bsc-mainnet', 'arc-mainnet', 'stable-mainnet', '']) assert.throws(() => parseArgs([chain]));
  for (const flag of ['--broadcast', '--private-key', '--owner']) assert.throws(() => parseArgs(['bsc-mainnet', '--owner', first, '--treasury', second, flag, first]));
});
test('rejects malformed and zero public addresses', () => {
  for (const address of ['abc', '0x0000000000000000000000000000000000000000']) {
    assert.throws(() => parseArgs(['bsc-mainnet', '--owner', address, '--treasury', second]));
  }
});
test('requires manifest chain and supported tier', () => {
  validateDeployment(valid(), 'bsc-mainnet');
  assert.throws(() => validateDeployment({ ...valid(), chainId: 8453 }, 'bsc-mainnet'));
  assert.throws(() => validateDeployment({ ...valid(), feeTier: 10000 }, 'bsc-mainnet'));
});
test('six-decimal native settlement cannot silently use generic V3', () => {
  assert.throws(() => validateDeployment({ ...valid(), baseDecimals: 6 }, 'bsc-mainnet'));
});
test('rejects quote precision truncation and malformed factory metadata', () => {
  assert.throws(() => validateDeployment({ ...valid(), quotes: [{ address: first, decimals: 262 }] }, 'bsc-mainnet'));
  assert.throws(() => validateDeployment({ ...valid(), contracts: { factory: 'no', weth: second } }, 'bsc-mainnet'));
});
const fork = () => ({ expectedPid: 100, listenerPids: [100], expectedChain: 56, actualChain: 56,
  expectedBlock: '0x123', actualBlock: '0x123', expectedHash: '0xabc', actualHash: '0xabc' });
test('a same-chain listener on a raced port is not our fork', () => {
  assertForkIdentity(fork());
  assert.throws(() => assertForkIdentity({ ...fork(), listenerPids: [200] }));
  assert.throws(() => assertForkIdentity({ ...fork(), listenerPids: [] }));
  assert.throws(() => assertForkIdentity({ ...fork(), listenerPids: [100, 200] }));
});
test('same chain ID alone cannot validate an unpinned or different fork', () => {
  assert.throws(() => assertForkIdentity({ ...fork(), actualChain: 1 }));
  assert.throws(() => assertForkIdentity({ ...fork(), actualBlock: '0x124' }));
  assert.throws(() => assertForkIdentity({ ...fork(), actualHash: '0xdef' }));
});
test('cancellation stops an active owned child and is safe to repeat', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: {}, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  try {
    await stopChild(child);
    assert.notEqual(child.signalCode, null);
    await stopChild(child);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
