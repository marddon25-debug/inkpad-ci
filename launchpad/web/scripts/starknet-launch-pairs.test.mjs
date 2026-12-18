#!/usr/bin/env node
// $STARKPAD as a launch pair: OPEN since 2026-12-14 (owner: "there will be no migration, so open it from now"), on the
// current token. lib/starknet/launchPairs.ts puts it second (STRK stays the default) for Pro pool launches; the curve
// stays STRK-only; NEXT_PUBLIC_STARKPAD_PAIR=0 closes it. LAUNCH_QUOTES / EXTRA_QUOTES are untouched (every token's
// market read); market.ts adds the pair as a quote only for launches paired with it. Trade + price wiring pinned here.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.NEXT_PUBLIC_STARKPAD_PAIR;
const { LAUNCH_QUOTES } = await import("../lib/starknet/constants.ts");
const LP = await import("../lib/starknet/launchPairs.ts");
const { localTokenLogo } = await import("../lib/coinLogos.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const CUR = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const NEW = "0x0" + "5a".repeat(30) + "1";

test("open: STRK first, $STARKPAD (the current token) second, then LAUNCH_QUOTES; LAUNCH_QUOTES itself unchanged", () => {
  assert.equal(LP.LAUNCH_PAIRS.length, LAUNCH_QUOTES.length + 1);
  assert.equal(LP.LAUNCH_PAIRS[0].symbol, "STRK");
  assert.equal(LP.LAUNCH_PAIRS[1].symbol, "STARKPAD");
  assert.equal(BigInt(LP.LAUNCH_PAIRS[1].address), BigInt(CUR));
  assert.equal(LP.LAUNCH_PAIRS[1].decimals, 18);
  assert.deepEqual(LP.LAUNCH_PAIRS.slice(2), LAUNCH_QUOTES.slice(1));
  assert.ok(!LAUNCH_QUOTES.some((q) => BigInt(q.address) === BigInt(CUR)), "not in LAUNCH_QUOTES (EXTRA_QUOTES drives every market read)");
  assert.equal(LP.launchPairOf(CUR)?.symbol, "STARKPAD", "listing / readers accept it by address");
  assert.ok(LP.isStarkpadPair(CUR));
  assert.equal(BigInt(JSON.parse(read("lib/starknet/starkpadPair.json")).token), BigInt(CUR));
});

test("closed by the flag: NEXT_PUBLIC_STARKPAD_PAIR=0 gives LAUNCH_QUOTES again (pure)", () => {
  assert.deepEqual(LP.launchPairs(null), LAUNCH_QUOTES);
});

test("live (pure): $STARKPAD second, STRK still the default; found by address in any padding; never twice", () => {
  const list = LP.launchPairs(NEW, { symbol: "STARKPAD", decimals: 18 });
  assert.equal(list.length, LAUNCH_QUOTES.length + 1);
  assert.equal(list[0].symbol, "STRK");
  assert.deepEqual(list[1], { address: "0x" + BigInt(NEW).toString(16).padStart(64, "0"), symbol: "STARKPAD", name: "STARKPad", decimals: 18 });
  assert.deepEqual(list.slice(2), LAUNCH_QUOTES.slice(1));
  assert.deepEqual(LP.launchPairs(list[1].address, { symbol: "STARKPAD", decimals: 18 }, list), list, "not added twice");
  assert.deepEqual(LP.launchPairs(LAUNCH_QUOTES[0].address, { symbol: "STARKPAD", decimals: 18 }), LAUNCH_QUOTES, "an existing quote's address is not re-added");
  assert.deepEqual(LP.launchPairs(NEW, { symbol: "strk", decimals: 18 }), LAUNCH_QUOTES, "a clashing symbol is refused (the API matches by symbol)");
  assert.deepEqual(LP.launchPairs(null), LAUNCH_QUOTES);
  assert.deepEqual(LP.launchPairs("STARKPAD"), LAUNCH_QUOTES, "a name is not an address");
  assert.ok(LP.isStarkpadPair(NEW.toUpperCase().replace("0X", "0x"), NEW));
  assert.ok(!LP.isStarkpadPair(CUR, NEW));
});

test("wiring: form, planner, listing, launch readers, picker price/depth, pool-mid and paired launches' market reads use the pair", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /const quoteToken = LAUNCH_PAIRS\.find\(\(q\) => q\.symbol === f\.quote\) \?\? LAUNCH_PAIRS\[0\];/);
  assert.match(lf, /options=\{pairRows\(LAUNCH_PAIRS, STARKPAD_TOKEN\)\.map\(\(q\) => \(\{ \.\.\.q, depth: q\.disabled \|\| q\.symbol\.toUpperCase\(\) === "STARKPAD" \? null : tierOf\(q\.address\) \}\)\)\}/);
  assert.doesNotMatch(lf, /LAUNCH_QUOTES/);
  const plan = read("lib/server/starknet/launch.ts");
  assert.match(plan, /const quote = LAUNCH_PAIRS\.find\(\(q\) => q\.symbol\.toUpperCase\(\) === String\(r\.quote \?\? "STRK"\)\.trim\(\)\.toUpperCase\(\)\);/);
  assert.match(plan, /const usd = p\.quote\.symbol === "USDC" \? 1 : await quoteUsd\(p\.quote\.address, p\.quote\.decimals\);/, "start price from the pair's live USD");
  assert.match(read("lib/server/starknet/launches.ts"), /const quote = launchPairOf\(quoteAddr\);\n  if \(!quote\) throw bad\("not a STARKPad launch: the pool is not paired with a launch asset"\);/);
  assert.equal((read("lib/server/starknet/tape.ts").match(/const quote = launchPairOf\(l\.quote\)!;/g) ?? []).length, 2);
  assert.equal((read("lib/server/starknet/rewards.ts").match(/launchPairOf\(/g) ?? []).length, 2);
  assert.match(read("lib/server/tokenStats.ts"), /const q = l \? launchPairOf\(l\.quote\) : undefined;/);
  // the picker's live price and depth (pairing.ts) and the pool-mid price (tokens.ts) know the pair
  const pr = read("lib/server/pairing.ts");
  assert.match(pr, /const q = LAUNCH_PAIRS\.find\(\(t\) => sameAddress\(t\.address, address\)\);/);
  assert.match(pr, /const assets = await reportAll\(ctx, LAUNCH_PAIRS\.map\(/);
  assert.doesNotMatch(pr, /LAUNCH_QUOTES/);
  assert.match(read("lib/server/starknet/tokens.ts"), /const q = \[\.\.\.CORE_TOKENS, \.\.\.LAUNCH_PAIRS, \.\.\.EXTRA_QUOTES\]\.find/);
  // market / chart / terminal reads: the pair is a quote only for a launch paired with it (registry), not every token
  const mk = read("lib/server/starknet/market.ts");
  assert.match(mk, /return l && isStarkpadPair\(l\.quote\) \? STARKPAD_QUOTE : \[\];/);
  assert.match(mk, /const pairQ = await pairQuotesFor\(token\);/);
  assert.match(mk, /\.\.\.extraQuotes\.map\(\(q\) => \(\{ \.\.\.q, address: snAddress\(q\.address\) \}\)\), \.\.\.pairQ\]/);
  assert.match(mk, /\.\.\.EXTRA_QUOTES, \.\.\.\(await pairQuotesFor\(token\)\)\]/);
  // the swap: STRK -> STARKPAD -> token through the launch's own pool from the registry (swap.ts, not edited)
  const sw = read("lib/server/starknet/swap.ts");
  assert.match(sw, /const l = await getLaunch\(T\)\.catch\(\(\) => null\);\n    if \(l\) return \{ pool: \{ \.\.\.l\.pool, fee: BigInt\(l\.pool\.fee\) \}, quote: l\.quote \};/);
  assert.match(sw, /const hubs = \[USDC\.address, STRK\.address, ETH\.address\]/, "STRK -> USDC -> STARKPAD: the pair's pools are USDC pools");
  // the curve stays STRK-only
  assert.doesNotMatch(read("components/starknet/curve/CurveLaunch.tsx"), /LAUNCH_PAIRS|starkpadPair/);
  // LAUNCH_QUOTES (and EXTRA_QUOTES) never carry the pair
  assert.doesNotMatch(read("lib/starknet/constants.ts"), /39db4cc1c98ebb3e|starkpadPair|launchPairs/);
  assert.equal(localTokenLogo(CUR, "starknet"), "/starkpad-512.png");
});
