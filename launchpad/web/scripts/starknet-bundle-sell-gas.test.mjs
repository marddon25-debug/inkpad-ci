// STARKPad bundle: "Sell: 0 landed · 1 failed" on every retry (live, 2026-12-06 16:29+).
// Cause: the node refuses a v3 transaction whose MOST possible fee (Σ max_amount × max_price_per_unit) is above the
// account's STRK, checked before it runs. starknet.js sets both at +50% of the estimate (2.25x the cost). Measured on
// mainnet the same day, 9 $STARKPAD swaps: actual fee 0.15-0.53 STRK (l2_gas 12.0M-41.1M), so a limit of up to
// 1.19 STRK, while a bundle wallet that bought at 100% kept only 0.5 STRK. Its sell was refused, every time.
// Fix: buys keep 1.5 STRK; a trade's limits are fitted into the STRK the wallet holds (or it says so, sending nothing);
// every failed leg carries a plain reason, shown on its row and in the run's toast (= the client-error line).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const G = await import("../lib/bundle/snGasFit.ts");

const STRK = 10n ** 18n;
// the most expensive measured sell: l2_gas 41,099,360 at ~1.29e10 fri, l1_data_gas 1,408 (0.529 STRK actual)
const est = { l2: 41_099_360n, l2p: 12_870_000_000n, d: 1_408n, dp: 1_000_000n };
const sdk = (e) => ({
  l1_gas: { max_amount: 0n, max_price_per_unit: 0n },
  l2_gas: { max_amount: (e.l2 * 150n) / 100n, max_price_per_unit: (e.l2p * 150n) / 100n },
  l1_data_gas: { max_amount: (e.d * 150n) / 100n, max_price_per_unit: (e.dp * 150n) / 100n },
});

test("the live failure, reproduced: the SDK's limit for a measured sell is above the old 0.5 STRK reserve", () => {
  const rb = sdk(est);
  const limit = G.maxFeeOf(rb);
  assert.ok(limit > 5n * STRK / 10n, `limit ${limit}`);
  assert.ok(limit < G.SN_GAS_RESERVE, "the new 1.5 STRK reserve covers it");
});

test("fitBounds: SDK limits untouched when covered; tighter (never under +20% gas, +10% price) when not; null when it can't", () => {
  const rb = sdk(est);
  assert.equal(G.fitBounds(rb, 2n * STRK), rb);
  // a wallet left with 0.7 STRK by the old reserve plus a little: fits with tighter margins
  const fit = G.fitBounds(rb, 7n * STRK / 10n);
  assert.ok(fit && G.maxFeeOf(fit) <= 7n * STRK / 10n);
  assert.ok(BigInt(fit.l2_gas.max_amount) >= (est.l2 * 120n) / 100n, "gas margin at least +20%");
  assert.ok(BigInt(fit.l2_gas.max_price_per_unit) >= (est.l2p * 110n) / 100n, "price margin at least +10%");
  // 0.5 STRK can't carry a 0.53 STRK trade at any safe margin: nothing is sent, and the sentence says why
  assert.equal(G.fitBounds(rb, 5n * STRK / 10n), null);
  const note = G.gasShortNote(G.maxFeeOf(rb), 5n * STRK / 10n);
  assert.match(note, /^not enough STRK for gas: this trade can cost up to 1\.\d\d STRK and the wallet holds 0\.50\. Fund this wallet with STRK, then try again\. Nothing was sent$/);
});

test("plainLegError: node text becomes a sentence; our own sentences pass through", () => {
  assert.equal(G.plainLegError(new Error("RPC: starknet_addInvokeTransaction with params {…} 55: Account validation failed: Resources bounds (…) exceed balance (500000000000000000)")), "not enough STRK for gas in this wallet. Fund it with STRK, then try again. Nothing was sent");
  assert.match(G.plainLegError(new Error("52: Invalid transaction nonce"), true), /still settling.*Nothing was sent$/);
  assert.match(G.plainLegError(new Error("20: Contract not found")), /isn't set up on chain yet/);
  assert.equal(G.plainLegError(new Error("41: Transaction execution error: {\"selector\":\"0x15d40a3d6ca2ac30f4031e42be28da9b056fef9bb7357ac5e85627ee876e5ad\"}")), "the network refused this trade. Nothing was sent");
  assert.equal(G.plainLegError(new Error("weird node thing"), true), "the network refused this trade. It may still land: check the wallet on the explorer before retrying");
  assert.equal(G.plainLegError(new Error("not enough JOB in this wallet")), "not enough JOB in this wallet");
  assert.match(G.plainRevert("u256_sub Overflow"), /held less than the trade needed/);
  assert.match(G.plainRevert("0x496e73756666696369656e74"), /did not happen/);
});

test("wiring: the trade fits its limits before sending; failures and reverts are plain; the reason reaches the row and the toast", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts");
  // round 3: the step-1 read is reused when nothing was deployed since (a fresh read otherwise)
  assert.match(A, /const strkNow = r\.deployFee === 0n && preStrk\(r\.i\) !== null \? preStrk\(r\.i\)! : await balanceOf\(STRK\.address, r\.w\.address\);\n\s+const resourceBounds = fitBounds\(/);
  assert.match(A, /if \(!resourceBounds\) throw new Error\(gasShortNote\(/);
  assert.match(A, /put\(i, \{ phase: "failed", note: plainLegError\(e\) \}\);/);
  // pass 3: the trade's send goes through sendLeg (lib/starknet/bundleSpeed.ts); its failure is worded the same way
  assert.match(A, /note: out\.nonceStale \? "[^"]+" : plainLegError\(out\.error, true\) \}\);/);
  assert.match(A, /rc\.state === "reverted" \? plainRevert\(rc\.reason\)/);
  assert.match(A, /execute\(r\.js, \{ tip: 0n, nonce, resourceBounds: r\.resourceBounds \}\)/, "the fitted limits are what is sent (at sendLeg's nonce)");
  const D = read("components/bundle/StarknetDesk.tsx");
  assert.match(D, /const why = firstFailure\(res\);/);
  assert.match(D, /\$\{why \? `\. \$\{why\}` : ""\}/);
  assert.match(D, /\{l\?\.phase === "failed" && l\.note \? <p className="col-span-full break-words text-\[11px\] leading-snug text-down" data-row-reason>/);
  // the toast is what reaches the client-error log (Toast.tsx reports err toasts)
  assert.match(read("components/Toast.tsx"), /if \(t\.kind === "err" && !\/cancel\|reject\|denied\/i\.test\(t\.text\)\) reportClientError\(t\.text\);/);
});
