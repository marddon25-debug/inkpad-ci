// Token page "Pay with" / "Receive in" (lib/starknet/payWith.ts + SwapBox wiring): the default source is what the
// user holds, the STRK reserve math is exact (Max leaves 5 STRK), and each "Receive in" goes where it says.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const W = await import("../lib/starknet/payWith.ts");
const { maxSpend, starknetReserve } = await import("../lib/client/gasReserve.ts");
const E18 = 10n ** 18n;

test("default source: STRK on every Starknet token page, whatever the wallets hold", () => {
  assert.equal(W.DEFAULT_PAY_KEY, "sn:STRK");
  assert.equal(W.defaultPaySource(), "sn:STRK");
  assert.ok(W.paySource(W.defaultPaySource()) && W.paySource(W.defaultPaySource()).where === "starknet");
  for (const k of ["sn:STRK", "sn:ETH", "sn:USDC", "x:ETHEREUM_MAINNET:ETH", "x:BASE_MAINNET:ETH", "x:ARBITRUM_MAINNET:ETH", "x:BASE_MAINNET:USDC", "x:SOLANA_MAINNET:SOL", "x:ARC_MAINNET:USDC"]) assert.ok(W.paySource(k), k);
  // SwapBox starts on it and no balance-driven effect switches it to another token or chain
  const sb = read("components/starknet/SwapBox.tsx");
  assert.match(sb, /useState\(defaultPaySource\(\)\)/);
  assert.doesNotMatch(sb, /autoPicked|srcTouched|onHeld=|setSrc\(pick\.key\)|defaultPaySource\(\{/, "no automatic switch away from STRK");
  // the user's own picks only: the pay picker, and "Buy with it" on an unfinished cross-chain buy (a click)
  assert.equal((sb.match(/setSrc\(/g) ?? []).length, 2, "setSrc only from the user's own picks");
  const bw = sb.slice(sb.indexOf("const buyWith = (coin: string, amt: string) => {"), sb.indexOf("const flip = () => {"));
  assert.match(bw, /setSrc\(/, "the second one is buyWith, run only by the UnfinishedBuy button");
  assert.match(sb, /<UnfinishedBuy onBuyWith=\{buyWith\}/);
  assert.match(sb, /const payRef = useRef<PickTok>\(asPick\(STRK\)\)/, "the Starknet side starts on STRK too");
  assert.match(sb, /setSell\(\(s\) => \(s \? find\(s\.address\) \?\? s : find\(STRK\.address\) \?\? asPick\(STRK\)\)\)/);
  // the quick-buy prewarm quotes from STRK
  assert.match(sb, /quoteCache\.get\(ckOf\(taker \|\| QUOTE_TAKER, STRK\.address, token/);
});

test("receive address: one pluggable input (connected, then linked, then pasted)", () => {
  assert.equal(W.payReceiver({}), undefined);
  assert.equal(W.payReceiver({ connected: "0x0abc" }), "0x0abc");
  assert.equal(W.payReceiver({ linked: "0x0def", pasted: "0x01" }), "0x0def");
  assert.equal(W.payReceiver({ connected: "nope", pasted: " 0x01 " }), "0x01");
  assert.equal(W.payReceiver({ connected: "0x0" }), undefined, "zero is no address");
});

test("catalog: every requested chain and token, with exact decimals; natives flagged", () => {
  const want = { ETHEREUM_MAINNET: ["ETH", "USDC", "USDT", "DAI"], BASE_MAINNET: ["ETH", "USDC"], ARBITRUM_MAINNET: ["ETH", "USDC"], BSC_MAINNET: ["BNB", "USDT", "USDC"], SOLANA_MAINNET: ["SOL", "USDC", "USDT"], ROBINHOOD_MAINNET: ["USDG"] };
  for (const [c, syms] of Object.entries(want)) for (const sym of syms) assert.ok(W.paySource(`x:${c}:${sym}`), `${c} ${sym}`);
  assert.equal(W.PAY_SOURCES.filter((s) => s.where === "chain").length, 15, "exactly the requested set");
  // held-only coins (Arc): shown when held, the route planner decides availability
  assert.equal(W.paySource("x:ARC_MAINNET:USDC").decimals, 6, "Arc's ERC-20 USDC view (not the 18-decimal native)");
  assert.ok(!W.isMeasuredSource("x:ARC_MAINNET:USDC") && W.isMeasuredSource("x:BASE_MAINNET:USDC"));
  assert.ok(W.ALL_CHAIN_SOURCES.length === 17 && W.ALL_PAY_CHAINS.some((c) => c.key === "ARC_MAINNET"));
  for (const k of ["x:BASE_MAINNET:USDT", "x:BASE_MAINNET:DAI", "x:ARBITRUM_MAINNET:USDT", "x:ARBITRUM_MAINNET:DAI", "x:ROBINHOOD_MAINNET:ETH"]) assert.equal(W.paySource(k), undefined, `${k} not offered`);
  const dec = (k) => W.paySource(k).decimals;
  assert.equal(dec("x:BSC_MAINNET:USDT"), 18, "BSC's USDT is 18 decimals");
  assert.equal(dec("x:ETHEREUM_MAINNET:USDT"), 6);
  assert.equal(dec("x:SOLANA_MAINNET:SOL"), 9);
  assert.equal(dec("x:ROBINHOOD_MAINNET:USDG"), 6);
  assert.ok(W.isNativeSource(W.paySource("x:BSC_MAINNET:BNB")) && W.isNativeSource(W.paySource("x:SOLANA_MAINNET:SOL")));
  assert.ok(!W.isNativeSource(W.paySource("x:BASE_MAINNET:USDC")));
});

test("visible sources: what the wallet holds + the pick; natives stand in without a wallet; Show all = everything", () => {
  const keys = (o) => W.visibleSources(o).map((s) => s.key);
  const none = keys({ held: {}, selected: "sn:STRK", showAll: false, evm: false, solana: false });
  assert.deepEqual(none, ["x:ETHEREUM_MAINNET:ETH", "x:BASE_MAINNET:ETH", "x:ARBITRUM_MAINNET:ETH", "x:BSC_MAINNET:BNB", "x:SOLANA_MAINNET:SOL", "x:ROBINHOOD_MAINNET:USDG"]);
  const evm = keys({ held: { "x:BASE_MAINNET:USDC": 5n, "x:BASE_MAINNET:ETH": 0n, "x:ARBITRUM_MAINNET:ETH": null }, selected: "x:ETHEREUM_MAINNET:ETH", showAll: false, evm: true, solana: false });
  assert.ok(evm.includes("x:BASE_MAINNET:USDC") && evm.includes("x:ETHEREUM_MAINNET:ETH"));
  assert.ok(!evm.includes("x:BASE_MAINNET:ETH"), "a zero balance is hidden");
  assert.ok(!evm.includes("x:ARBITRUM_MAINNET:ETH"), "an unknown balance is hidden");
  assert.ok(evm.includes("x:SOLANA_MAINNET:SOL"), "no Solana wallet: its native coin stands in");
  assert.equal(keys({ held: {}, selected: "", showAll: true, evm: true, solana: true }).length, 15);
});

test("reserve math: exact top-up, Max leaves 5 STRK, the split never eats the buy", () => {
  assert.equal(W.STRK_RESERVE_RAW, 5n * E18);
  assert.equal(W.reserveTopUp(0n), 5n * E18);
  assert.equal(W.reserveTopUp(5n * 10n ** 17n), 45n * 10n ** 17n);
  assert.equal(W.reserveTopUp(2n * E18), 3n * E18);
  assert.equal(W.reserveTopUp(5n * E18), 0n);
  assert.equal(W.reserveTopUp(7n * E18), 0n);
  assert.equal(W.reserveTopUp(null), 5n * E18, "unknown balance: the whole reserve");
  assert.equal(W.reserveTopUp(1n, 0n), 0n, "toggle off");
  // Max when paying with STRK: the SwapBox reserve is max(5 STRK, the gas rule), through the shared maxSpend
  const bal = 10n * E18 + 123n;
  const reserve = W.STRK_RESERVE_RAW > starknetReserve(null) ? W.STRK_RESERVE_RAW : starknetReserve(null);
  const max = maxSpend({ balance: bal, gasCoin: true, reserve });
  assert.equal(bal - max, 5n * E18, "exactly 5 STRK left");
  assert.equal(W.maxStrkSpend(bal), 5n * E18 + 123n);
  assert.equal(W.maxStrkSpend(E18), 0n);
  // split: cost + 3%, rounded up, capped at a quarter of the input; exact sum
  const s = W.reserveSplit(1000n, 2n * E18, 100n);
  assert.deepEqual(s, { reserve: 103n, rest: 897n });
  assert.equal(s.reserve + s.rest, 1000n);
  assert.deepEqual(W.reserveSplit(100n, 2n * E18, 100n), { reserve: 25n, rest: 75n }, "a tiny buy still buys");
  assert.deepEqual(W.reserveSplit(1000n, 0n, 100n), { reserve: 0n, rest: 1000n });
  assert.deepEqual(W.reserveSplit(1000n, 2n * E18, 0n), { reserve: 0n, rest: 1000n }, "no price: no reserve");
  assert.equal(W.reserveLabel(2n * E18), "2 STRK");
  assert.equal(W.reserveLabel(15n * 10n ** 17n), "1.5 STRK");
});

test("receive in: Starknet tokens swap, other networks go out as ETH there", () => {
  assert.deepEqual(W.receiveRoute("sn:STRK"), { kind: "swap", buy: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d" });
  assert.deepEqual(W.receiveRoute("sn:USDC"), { kind: "swap", buy: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb" });
  assert.deepEqual(W.receiveRoute("x:ETHEREUM_MAINNET:ETH"), { kind: "out", network: "ETHEREUM_MAINNET", destToken: "ETH" });
  assert.deepEqual(W.receiveRoute("x:BASE_MAINNET:ETH"), { kind: "out", network: "BASE_MAINNET", destToken: "ETH" });
  assert.deepEqual(W.receiveRoute("x:ARBITRUM_MAINNET:ETH"), { kind: "out", network: "ARBITRUM_MAINNET", destToken: "ETH" });
  assert.equal(W.receiveRoute("nope").kind, "swap", "unknown key falls back to STRK");
  // the bridge-out's own token names: Arbitrum USDT is USDT0, BNB Chain and Solana stables, Robinhood ETH
  assert.deepEqual(W.receiveRoute("x:ARBITRUM_MAINNET:USDT0"), { kind: "out", network: "ARBITRUM_MAINNET", destToken: "USDT0" });
  assert.deepEqual(W.receiveRoute("x:BSC_MAINNET:USDT"), { kind: "out", network: "BSC_MAINNET", destToken: "USDT" });
  assert.deepEqual(W.receiveRoute("x:SOLANA_MAINNET:USDC"), { kind: "out", network: "SOLANA_MAINNET", destToken: "USDC" });
  assert.deepEqual(W.receiveRoute("x:ROBINHOOD_MAINNET:ETH"), { kind: "out", network: "ROBINHOOD_MAINNET", destToken: "ETH" });
  assert.equal(W.RECEIVE_IN.find((r) => r.key === "x:ARBITRUM_MAINNET:USDT0").label, "USDT · Arbitrum");
  // any Starknet token from the picker's search: "sn:0x…"
  const any = "0x" + "0".repeat(10) + "39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
  assert.deepEqual(W.receiveRoute(`sn:${any}`), { kind: "swap", buy: any });
  assert.equal(W.snTokenOf(`sn:${any}`), any);
  assert.equal(W.snTokenOf("sn:STRK"), "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
  assert.equal(W.snTokenOf("x:BASE_MAINNET:ETH"), undefined);
});

test("SwapBox: one main selector, no hidden link, reserve wired into Max, the send and the bridge", () => {
  const s = read("components/starknet/SwapBox.tsx");
  assert.match(s, /<PayPicker mode=\{payable \? "pay" : "receive"\}/);
  // collapsed: other chains only inside the picker; the cross-chain form is the compact one (one line, steps after Buy)
  assert.match(s, /<BridgeAny compact /);
  const pp = read("components/starknet/PayPicker.tsx");
  assert.match(pp, /"Search any coin or chain" : "Search coin or chain"/);
  assert.match(pp, /Your balances/);
  assert.match(pp, /\{open && \(/, "the list renders only when opened");
  assert.doesNotMatch(pp, /[\u{1F300}-\u{1FAFF}]/u, "no emojis");
  const ba = read("components/starknet/BridgeAny.tsx");
  assert.match(ba, /From \{chain\?\.name \?\? "…"\}\{route \? ` · about \$\{fmtT\(route\.seconds\)\} · fee \$\{fmtUsd\(route\.feeUsd\)\}`/);
  assert.doesNotMatch(s, /data-pay-cross-open/);
  assert.doesNotMatch(s, /Pay from another chain…/);
  assert.match(s, /const maxReserve = sellsStrk \? \(reserveRaw > starknetReserve\(feeFri\)/);
  assert.match(s, /Includes \$\{reserveLabel\(STRK_RESERVE_RAW\)\} for future fees/);
  assert.match(s, /strkReserve=\{reserveRaw\}/);
  assert.match(s, /await withStrkReserve\(p, need\)\.catch\(\(\) => p\.calls\)/);
  assert.match(s, /dest0=\{recvDest\}/);
  const e = read("components/starknet/bridgeInEngine.ts");
  // the arrival's STRK top-up rides in the same transaction as the buy, only at a fair price
  assert.match(e, /plan = \{ \.\.\.plan, calls: \[\.\.\.gas\.calls, \.\.\.rest\.calls\] \}/);
  assert.match(e, /minOf\(rest\) >= fair/);
});

test("picker marks a held source unavailable only on a definite no-route answer, keeps the pick, caches 30 min", () => {
  const src = readFileSync(new URL("../components/starknet/PayPicker.tsx", import.meta.url), "utf8");
  assert.match(src, /export function useDeadSources/);
  assert.match(src, /dead: j\.routes\.length === 0/, "empty routes = no route");
  assert.match(src, /r\.status === 400\) \{ m\[h\.s\.key\] = \{ t: Date\.now\(\), dead: true \}/, "planner refusal = no route");
  assert.match(src, /if \(!r\.ok\) return; \/\/ unknown/, "429/5xx = unknown, stays available");
  assert.match(src, /current: value/, "the current pick never disappears");
  assert.match(src, /useDeadSources\(open && pay, heldChain/, "only after the picker opens, only held coins");
  assert.match(src, /DEAD_TTL = 1_800_000/);
});
