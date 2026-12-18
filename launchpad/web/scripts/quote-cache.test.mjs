// Display-only quote caches (lib/client/exec.ts): the exact quote comes from short-lived cached reads, but NOTHING that
// signs may ever read them (owner rule: a cached value never feeds a signature).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const exec = readFileSync(new URL("../lib/client/exec.ts", import.meta.url), "utf8");
const fn = (name) => { const a = exec.indexOf(name); assert.ok(a > 0, name); const b = exec.indexOf("\nexport ", a + 10); return exec.slice(a, b > 0 ? b : undefined); };

test("quoteTrade (display) uses the caches", () => {
  const q = fn("export async function quoteTrade(");
  assert.match(q, /cachedRead\(ckey\(c, "route", side\)/);
  assert.match(q, /priceIt\(c, side, amt, owner, true, route, true\)/);
  assert.match(q, /priceIt\(c, side, amt, owner, feeOn, null, true\)/);
});

test("the signing path never reads a display cache", () => {
  const t = fn("export async function tradeClient(");
  assert.doesNotMatch(t, /cachedRead|levyFor\(|, true\)\s*;?\s*\/\/ display/);
  // priceIt / estimateOut default to NOT display, so any caller that doesn't say so reads the chain
  assert.match(exec, /async function priceIt\([^)]*display = false\)/);
  assert.match(exec, /async function estimateOut\([^)]*display = false\)/);
  assert.match(exec, /async function priceViaFeeRoute\([^)]*display = false\)/);
});

test("a landed trade drops the token's cached reads", () => {
  assert.match(exec, /export function invalidateQuoteCache\(token: string\)/);
  const panel = readFileSync(new URL("../components/TradePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /ex\.invalidateQuoteCache\(token\)/);
});
