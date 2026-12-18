import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWholeMoveAmount } from '../lib/client/moveAmount.ts';

test('whole amounts remain exact', () => {
  assert.equal(parseWholeMoveAmount('5', 8), 5);
  assert.equal(parseWholeMoveAmount('0005', 8), 5);
  assert.equal(parseWholeMoveAmount('9007199254740991'), Number.MAX_SAFE_INTEGER);
});
test('decimal, exponent, sign and punctuation are rejected, never rewritten', () => {
  for (const text of ['1.5', '1e3', '1,000', '-1', '+1', ' 5', '5 ', 'Infinity', 'NaN', '']) assert.equal(parseWholeMoveAmount(text), null, text);
});
test('unsafe integers, enormous input and zero cannot reach BigInt conversion in the UI', () => {
  for (const text of ['0', '000', '9007199254740992', '9'.repeat(400)]) assert.equal(parseWholeMoveAmount(text), null, text);
});
test('scaled token amount fits on-chain u64', () => {
  assert.equal(parseWholeMoveAmount('184467440737', 8), 184467440737);
  assert.equal(parseWholeMoveAmount('184467440738', 8), null);
  assert.equal(parseWholeMoveAmount('18', 18), 18);
  assert.equal(parseWholeMoveAmount('19', 18), null);
});
test('invalid decimals fail closed', () => {
  for (const decimals of [-1, 1.5, 20, NaN, Infinity]) assert.equal(parseWholeMoveAmount('1', decimals), null);
});
