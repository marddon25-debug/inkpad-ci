// STARKPad bundle desk (2026-12-06), proven end to end on a mainnet fork with `npm run fork:starknet-desk`
// (starknet-devnet 0.12 --fork-network): fund -> buy -> sell -> sweep, 3 wallets, every leg landed, fee to the platform.
// The fork found: a 100% buy spent the gas too (its dry run failed with the node's raw request dump). Pinned here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const A = read("lib/client/bundle/starknetAdapter.ts");

test("a buy keeps 1.5 STRK per wallet for its later sell's gas, and a wallet under it sits out", () => {
  // 1.5 since 2026-12-06 (0.5 left every sell after a 100% buy refused: scripts/starknet-bundle-sell-gas.test.mjs)
  assert.match(read("lib/bundle/snGasFit.ts"), /export const SN_GAS_RESERVE = 15n \* 10n \*\* 17n;/);
  assert.match(A, /export \{ SN_GAS_RESERVE \};/);
  // pass 2: the user's keep-back may raise it, never lower it
  assert.match(A, /const keep = p\.keepQuote !== undefined && p\.keepQuote > SN_GAS_RESERVE \? p\.keepQuote : SN_GAS_RESERVE;/);
  assert.match(A, /const room = strk > keep \? strk - keep : 0n;/);
  assert.match(A, /if \(room <= 0n\) \{ put\(i, \{ phase: "skipped", note: `under \$\{strkText\(keep\)\} STRK: kept for gas` \}\); return null; \}/);
  assert.match(A, /const fee = p\.side === "buy" \? \(size \* BigInt\(p\.feeBps\)\) \/ 10_000n : 0n;/, "the fee is on the size actually bought");
});

test("a refused dry run reads in plain words, never the node's request dump", () => {
  // pass 2: trades and sweeps share the bulk estimate; its per-wallet fallback words a refusal the same way
  // pass 3: the per-wallet estimate is `single` (estimateIsolating), judged by the node's answer, not the echoed request
  assert.match(A, /const single = \(x: Item\): Promise<Est \| Error> => x\.acct\.estimateInvokeFee\(x\.js, \{ tip: 0n, nonce: x\.nonce \}\)\.catch\(async \(e\) => \{/);
  assert.match(A, /if \(!isNonceError\(e\)\) return dryRunRefused\(e\);/);
  assert.equal((A.match(/const ests = await estimateMany\(items\);/g) ?? []).length, 4, "trade, sweep, claim and collect-claimed (2026-12-12 fees & rewards)");
  assert.match(A, /nothing was sent/);
  // errText keeps the node's own words after the request, drops the request
  const body = A.slice(A.indexOf("const errText"), A.indexOf("/** STRK a bundle buy leaves"));
  const errText = new Function(`${body.replace(/^const errText = /, "return ").replace(/;\s*\/\*\*[\s\S]*$/, "").replace(/\(e: unknown\)/, "(e)").replace(/code\.index!/, "code.index").replace(/ as Error/g, "")}`)();
  const out = errText(new Error('RPC: starknet_estimateFee with params { "request": [ { "type": "INVOKE", "sender_address": "0x1" } ] }\n\n 41: Transaction execution error: insufficient balance'));
  assert.equal(out, "RPC: starknet_estimateFee · 41: Transaction execution error: insufficient balance");
});

test("funded wallets deploy right away (shared with a trade clicked meanwhile), one deploy per wallet", () => {
  assert.match(A, /if \(l\.ok\) void pool\(chunk, 6, \(x\) => ensureDeployed\(x\.wallet\)\.catch\(\(\) => 0n\)\);/);
  assert.match(A, /let p = deploying\.get\(w\.address\);/);
  assert.match(A, /if \(deployed\.has\(w\.address\)\) return Promise\.resolve\(0n\);/);
});

test("every button's charge shows before it is clicked: amount, fee, recipient, referrer share", () => {
  const ui = read("components/bundle/MultiChainBundle.tsx");
  for (const k of ["buy", "sell", "fund"]) assert.match(ui, new RegExp(`data-fee-preview="${k}"`));
  assert.match(ui, /`STARKPad \(\$\{short\(V2\.platformRecipient\)\}\)`/);
  assert.match(ui, /20% of it to your referrer/);
  assert.match(ui, /each keeps \$\{fmt\(reserve, 18\)\} STRK for gas/);
});

test("Keplr is offered in the connect sheet even when it isn't installed (with its install link)", () => {
  assert.match(read("lib/client/wallets/core.ts"), /\{ id: "keplr", name: "Keplr", networks: \["starknet"\], popular: true,[^\n]*url: "https:\/\/www\.keplr\.app\/get" \}/);
});

test("the fork harness only ever talks to a local fork", () => {
  const h = read("scripts/starknet-desk-fork.mjs");
  assert.match(h, /if \(!\/\^http:\\\/\\\/\(127\\\.0\\\.0\\\.1\|localhost\)\[:\/\]\/\.test\(FORK\)\) throw/);
});
