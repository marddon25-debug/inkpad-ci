// The oracle pool's pricing on the web side (lib/multichain/oracle.ts) is the contract's
// (contracts/src/crosschain/UniOraclePool.sol): x*y=k, fee off the input on buys and off the output on sells.
//   node --experimental-strip-types --test scripts/multichain-oracle.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

const O = await import("../lib/multichain/oracle.ts");
const T = 1_000_000_000n * 10n ** 18n, Q = 10n * 10n ** 18n;

test("buy: fee off the input, then x*y=k (UniOraclePool.buy)", () => {
  const v = 10n ** 17n, inNet = v - (v * 150n) / 10_000n;
  assert.equal(O.oracleBuyOut(T, Q, v, 150), (T * inNet) / (Q + inNet));
});

test("sell: x*y=k, then fee off the output (UniOraclePool.sell)", () => {
  const t = 10_000_000n * 10n ** 18n, gross = (Q * t) / (T + t);
  assert.equal(O.oracleSellOut(T, Q, t, 150), gross - (gross * 150n) / 10_000n);
});

test("a round trip at one quote loses at least both fees", () => {
  const got = O.oracleBuyOut(T, Q, 10n ** 17n, 150);
  const back = O.oracleSellOut(T - got, Q + (10n ** 17n * 9850n) / 10_000n, got, 150);
  assert.ok(back <= (10n ** 17n * 9850n * 9850n) / 100_000_000n, "both fees, compounded: 0.985^2");
});

test("impact and the parsed quote", () => {
  assert.equal(O.oracleImpactBps(T, T / 20n), 500);
  const q = O.parseOracleQuote({ taker: "0x0000000000000000000000000000000000000001", tokenReserve: "1", quoteReserve: "2", mirrored: "3", issuedAt: "4", expiry: "8", feeBps: 130, side: 2, maxIn: "99", nonce: "5" });
  assert.equal(q.side, 2);
  assert.equal(q.maxIn, 99n);
  assert.equal(q.mirrored, 3n);
});
