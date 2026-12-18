// lib/multichain/solanaMarket.ts against the market program (contracts/solana/uni_oracle_market, oracle-market spec v1).
// The fixture is the market account exactly as the compiled program left it in litesvm, and what the program then paid
// for the next buy; the web must decode the account and quote the same amount, to the unit. The live devnet run
// (scripts/solana-market-devnet.mjs) checks the same on chain, fill by fill.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const K = await import("../lib/multichain/solanaMarket.ts");
const fx = JSON.parse(readFileSync(new URL("./fixtures/multichain-solana/market.json", import.meta.url), "utf8"));

test("the web decodes the program's market account and quotes its fill to the unit", () => {
  const data = Buffer.from(fx.market, "base64");
  assert.equal(data.length, K.MARKET_LEN);
  const m = K.decodeMarket(data);
  assert.equal(m.decimals, 9);
  assert.equal(m.fills, 1n);
  assert.equal(m.ring.length, 1, "one fill made, not yet in a push");
  assert.equal(m.mirrored, 0n);
  assert.equal(m.feeBps, 180);
  const q = K.quoteBuy(m, BigInt(fx.lamportsIn), BigInt(fx.slot), BigInt(fx.vaultTokens));
  assert.equal(q.error, null);
  assert.equal(q.out, BigInt(fx.tokensOut));
});

test("the web refuses what the program refuses", () => {
  const m = K.decodeMarket(Buffer.from(fx.market, "base64"));
  const slot = BigInt(fx.slot), inv = BigInt(fx.vaultTokens), amt = BigInt(fx.lamportsIn);
  assert.equal(K.quoteBuy(m, m.limits.maxFillQuote + 1n, slot, inv).error, "too-large");
  assert.equal(K.quoteBuy(m, amt, slot + m.limits.maxAgeSlots + 1n, inv).error, "stale");
  assert.equal(K.quoteBuy(m, amt, slot + m.limits.maxAgeSlots, inv).error, null, "at exactly max age it still fills");
  assert.equal(K.quoteBuy({ ...m, seq: 0n }, amt, slot, inv).error, "stale", "no push yet");
  assert.equal(K.quoteBuy({ ...m, paused: true }, amt, slot, inv).error, "paused");
  assert.equal(K.quoteBuy(m, amt, slot, 0n).error, "inventory");
  assert.equal(K.quoteBuy({ ...m, fills: m.mirrored + 32n }, amt, slot, inv).error, "mirror-lag");
  assert.equal(K.quoteSell(m, 100n * 10n ** 9n, slot, 0n).error, "inventory");
  assert.equal(K.quoteSell(m, 5n * 10n ** 9n, slot, 10n ** 18n).error, "too-small", "5 copies are under the minimum fill");
  assert.equal(K.quoteFill(m, "buyExactIn", amt, slot, inv, BigInt(fx.tokensOut) + 1n).error, "slippage");
});

test("exact-out quotes round the program's way", () => {
  const m = K.decodeMarket(Buffer.from(fx.market, "base64"));
  const slot = BigInt(fx.slot), inv = BigInt(fx.vaultTokens);
  const q = K.quoteFill(m, "buyExactOut", BigInt(fx.tokensOut), slot, inv);
  assert.equal(q.error, null);
  // paying the exact-out price through exact-in buys at least as much (exact-out rounds the input up)
  assert.ok(q.amountIn <= BigInt(fx.lamportsIn) + 2n && q.amountIn >= BigInt(fx.lamportsIn) - 2n, `${q.amountIn}`);
  assert.ok(K.quoteBuy(m, q.amountIn, slot, inv).out >= BigInt(fx.tokensOut));
});

test("instruction encodings match the program's borsh enum", async () => {
  const kit = await import("@solana/kit");
  const a = await kit.getAddressFromPublicKey((await kit.createKeyPairFromPrivateKeyBytes(new Uint8Array(32).fill(1))).publicKey);
  const k = { program: a, market: a, vault: a, quoteVault: a, mint: a };
  const le = (v, n) => Array.from({ length: n }, (_, i) => Number((BigInt(v) >> BigInt(8 * i)) & 0xffn));
  assert.deepEqual([...K.marketIx.push(k, a, { tokenReserve: 2n ** 70n + 3n, quoteReserve: 4n, mirrored: 6n, feeBps: 180 }).data], [1, ...le(2n ** 70n + 3n, 16), ...le(4, 16), ...le(6, 8), ...le(180, 2)]);
  assert.deepEqual([...(await K.marketIx.buyExactIn(k, a, 7n, 8n)).data], [2, ...le(7, 8), ...le(8, 8)]);
  assert.deepEqual([...(await K.marketIx.sellExactOut(k, a, 7n, 8n)).data].slice(0, 1), [5]);
  assert.deepEqual([...(await K.marketIx.withdraw(k, a, a, 1n, 2n)).data].slice(0, 1), [7]);
  assert.deepEqual([...K.marketIx.setPaused(k, a, true).data], [8, 1]);
  assert.deepEqual([...K.marketIx.quoteExactIn(k, false, 9n).data], [13, 0, ...le(9, 8)]);
  const l = { maxFillTokens: 1n, maxFillQuote: 2n, minFillQuote: 3n, windowTokensOut: 4n, windowQuoteOut: 5n, windowSlots: 6n, maxAgeSlots: 7n, maxImpactBps: 8, minFeeBps: 9 };
  assert.equal(K.marketIx.init(k, a, a, a, { pusher: a, keeper: a, guardian: a, treasury: a }, l).data.length, 1 + 32 * 5 + 8 * 7 + 4);
});
