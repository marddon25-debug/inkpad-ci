import { test } from "node:test";
import assert from "node:assert/strict";
import { FEATURED_TOKENS, MAX_TRACKED_TOKENS, parseTrackedTokens } from "../lib/featuredTokens.ts";

test("PAD is always checked on Arc mainnet", () => {
  const t = FEATURED_TOKENS["arc-mainnet"].find((x) => x.symbol === "PAD");
  assert.equal(t?.address.toLowerCase(), "0x7feba5bb54bfebfd4f93e90716fe241d0b07091d");
  assert.equal(t?.decimals, 18);
});

test("tracked tokens: malformed dropped, deduped case-insensitively, capped", () => {
  const a = "0x7FEBA5bB54BFEbFd4F93E90716Fe241d0B07091D";
  assert.deepEqual(parseTrackedTokens(`${a},${a.toLowerCase()},0xnot,,0x1`), [a]);
  assert.deepEqual(parseTrackedTokens(null), []);
  const many = Array.from({ length: 30 }, (_, i) => "0x" + i.toString(16).padStart(40, "0")).join(",");
  assert.equal(parseTrackedTokens(many).length, MAX_TRACKED_TOKENS);
});
