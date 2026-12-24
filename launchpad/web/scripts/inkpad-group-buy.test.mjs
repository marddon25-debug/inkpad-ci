// What a buy with several wallets of one person means for the token, said before the buy (lib/inkpad/groupBuy.ts). Offline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { INK_GROUP_NOTICE, inkGroupAsk, inkGroupShare, inkSupplyOf } = await import("../lib/inkpad/groupBuy.ts");
const E = 10n ** 18n, B = 1_000_000_000n * E;
const of = (p) => inkGroupShare({ held: 0n, spend: 0n, price: 0.00000001, supply: B, decimals: 18, coinDecimals: 18, ...p });

test("the share counts what the wallets hold and what they are to buy", () => {
  assert.equal(of({ held: 300_000_000n * E }), 30);
  assert.equal(of({ spend: E }), 10); // 1 ETH at 0.00000001 ETH each = 100 million of 1 billion
  assert.equal(of({ held: 200_000_000n * E, spend: E }), 30);
  assert.equal(of({ held: 900_000_000n * E, spend: 5n * E }), 100, "never more than all of it");
  assert.equal(inkGroupShare({ held: 0n, spend: 1_000_000n, price: 0.01, supply: 1_000_000n, decimals: 2, coinDecimals: 6 }), 1, "a coin and a token with other decimals");
});

test("no share is made up where the supply or the price is not known", () => {
  assert.equal(of({ supply: null }), null); assert.equal(of({ supply: 0n }), null);
  for (const price of [0, -1, NaN, Infinity]) assert.equal(of({ price, held: E }), null, String(price));
  assert.equal(inkGroupAsk(55, null), `These 55 wallets are all yours. ${INK_GROUP_NOTICE}`);
});

test("the words: the share, what checkers do, and no share called safe", () => {
  assert.equal(inkGroupAsk(55, 30.66), `Your wallets would hold up to 30.7% of the supply. ${INK_GROUP_NOTICE}`);
  assert.match(INK_GROUP_NOTICE, /can flag/); assert.match(INK_GROUP_NOTICE, /pump\.fun then hides it and stops buys there/);
  assert.doesNotMatch(INK_GROUP_NOTICE, /\d|safe|below|under/i);
});

test("the supply comes from this site's own answer, and a failed one is no supply", async () => {
  const real = globalThis.fetch, say = (f) => { globalThis.fetch = f; };
  try {
    say(async (u) => { assert.match(String(u), /\/api\/ink-token\/0xabc$/); return new Response(JSON.stringify({ totalSupply: String(B) })); });
    assert.equal(await inkSupplyOf("0xabc"), B);
    say(async () => new Response("{}", { status: 404 })); assert.equal(await inkSupplyOf("0xabc"), null);
    say(async () => new Response(JSON.stringify({ totalSupply: "lots" }))); assert.equal(await inkSupplyOf("0xabc"), null);
    say(async () => { throw new TypeError("fetch failed"); }); assert.equal(await inkSupplyOf("0xabc"), null);
  } finally { globalThis.fetch = real; }
});
