import assert from "node:assert/strict";
import { test } from "node:test";
import { hiddenFromFeeds, FEED_HIDDEN_TOKENS } from "../lib/feedHidden.ts";

test("the owner's own Arc tokens are hidden from feeds (by creator, and $UNIPAD by address)", () => {
  assert.equal(hiddenFromFeeds("arc-mainnet", "0x593541efe931cb95a1a0dae42b166bbbe972bac1", "0xA6274c9B22C127143B201294EDdc51C344444444"), true);
  assert.equal(hiddenFromFeeds("arc-mainnet", "0xC2FFbcfb814163d7e237d93449e32a04f6ab6c5c", null), true);
  assert.ok(FEED_HIDDEN_TOKENS.has("0xc2ffbcfb814163d7e237d93449e32a04f6ab6c5c"));
});

test("everyone else's tokens, and the owner's Elysium token ($ELYSPAD), stay listed", () => {
  assert.equal(hiddenFromFeeds("arc-mainnet", "0x1111111111111111111111111111111111111111", "0x73a5de6d00000000000000000000000000000000"), false);
  assert.equal(hiddenFromFeeds("elysium-mainnet", "0x75fd3a84395a642597447126846ae00d58f10d57", "0xa6274c9b22c127143b201294eddc51c344444444"), false);
});
