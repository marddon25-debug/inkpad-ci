// BUNDLE TRADE DESK: the pure planning behind the slider + bulk/slow execution (lib/bundleDesk.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

register(new URL("./alias-hook.mjs", import.meta.url));
const { portionAmounts, splitChunks, planSlow } = await import("../lib/bundleDesk.ts");

const seq = (xs) => { let i = 0; return () => xs[i++ % xs.length]; };

test("portion: sell takes pct of tokens, buy keeps the gas reserve", () => {
  const w = [{ tokens: 1000n, usdc: 5_030_000n }, { tokens: 0n, usdc: 10_000n }];
  assert.deepEqual(portionAmounts("sell", w, 25, 30_000n), [250n, 0n]);
  assert.deepEqual(portionAmounts("buy", w, 50, 30_000n), [2_500_000n, 0n]);
  assert.deepEqual(portionAmounts("sell", w, 150, 0n), [1000n, 0n]); // clamped
  assert.deepEqual(portionAmounts("sell", w, 12.5, 0n), [125n, 0n]); // fractional slider
});

test("splitChunks sums exactly, with and without jitter", () => {
  for (const j of [0, 0.3]) {
    const c = splitChunks(1_000_003n, 7, j, seq([0.1, 0.9, 0.5, 0.3]));
    assert.equal(c.length, 7);
    assert.equal(c.reduce((a, b) => a + b, 0n), 1_000_003n);
  }
  assert.deepEqual(splitChunks(0n, 3), [0n, 0n, 0n]);
});

test("planSlow: every unit scheduled once, ordered in time, within the duration", () => {
  const amounts = [900n, 0n, 300n];
  const plan = planSlow(amounts, 3, 60_000, true, seq([0.2, 0.7, 0.4, 0.9, 0.1]));
  assert.equal(plan.length, 6); // 2 live wallets × 3 steps
  const per = [0n, 0n, 0n];
  for (const l of plan) per[l.wallet] += l.amount;
  assert.deepEqual(per, amounts);
  for (let i = 1; i < plan.length; i++) assert.ok(plan[i].at >= plan[i - 1].at);
  assert.ok(plan.at(-1).at < 60_000);
  const flat = planSlow([10n, 10n], 2, 1000, false);
  assert.deepEqual(flat.map((l) => [l.wallet, l.amount, l.at]), [[0, 5n, 0], [1, 5n, 250], [0, 5n, 500], [1, 5n, 750]]);
});

test("rangeAmounts: % range per wallet stays inside [lo, hi] of each wallet; USDC range is capped by spendable", async () => {
  const { rangeAmounts } = await import("../lib/bundleDesk.ts");
  const w = [{ tokens: 10_000n, usdc: 5_050_000n }, { tokens: 0n, usdc: 20_000n }, { tokens: 1_000n, usdc: 1_050_000n }];
  const lo = rangeAmounts("sell", w, "pct", 2000n, 6000n, 50_000n, () => 0);
  const hi = rangeAmounts("sell", w, "pct", 2000n, 6000n, 50_000n, () => 0.999999);
  assert.deepEqual(lo, [2000n, 0n, 200n]);
  assert.deepEqual(hi, [5999n, 0n, 599n]);
  const buy = rangeAmounts("buy", w, "usdc", 2_000_000n, 3_000_000n, 50_000n, () => 0.5);
  assert.deepEqual(buy, [2_500_000n, 0n, 1_000_000n]); // 3rd wallet can only spend 1.0 USDC
});

// ── every wallet accounted for (2026-10-28: "not all wallets bundle") ──────────────────────────────────────────
// The user's 5-wallet $PAD bundle sell, tx 0x8655…, exactly as /api/token/…/trades served it: all 5 wallets sold
// on chain, the API repeated 3 of them (restored sweep re-recorded under the un-split key) and 3 wallets sold the
// SAME amount, so the tape (keyed tx+side+amount) showed 3 sells.
const H = "0x865582131119d0fbbdc4dc9e99c6ea38262006c1774368a269e193fe3883f8b2";
const W = { a: "0x158B64396b40eB45006a0c4382cf14D837A24AE7", b: "0x450BB577a69b39Fb39b44f0DE5141E04047F9E79", c: "0xC27Cb21941024f1DA4cC80377C13A980D897d291", d: "0x0569b2ac779A96a0e61Da9aC2DF40f2F64E3c178", e: "0xeE8305f93FdE6D5b303F254d93FB76db29A91801" };
const row = (trader, tokenAmount) => ({ txHash: H, side: "sell", trader, tokenAmount });
const served = [row(W.a, 8290535.932867493), row(W.a, 8290535.932867493), row(W.b, 8304421.137575122), row(W.b, 8304421.137575122),
  row(W.c, 8304421.98533749), row(W.d, 8304421.98533749), row(W.c, 8304421.98533749), row(W.e, 8304421.98533749)];

test("tape key: equal-sized wallets of one bundle tx stay separate rows; exact repeats collapse", async () => {
  const { tapeKey, dedupeTape } = await import("../lib/bundleDesk.ts");
  const oldKey = (t) => `${t.txHash.toLowerCase()}:${t.side}:${t.tokenAmount}`;
  assert.equal(new Set(served.map(oldKey)).size, 3); // the bug: 5 wallets sold, the tape showed 3
  assert.equal(new Set(served.map(tapeKey)).size, 5);
  const clean = dedupeTape(served);
  assert.equal(clean.length, 5);
  assert.deepEqual(new Set(clean.map((t) => t.trader)), new Set(Object.values(W)));
  assert.equal(tapeKey({ ...served[0], txHash: H.toUpperCase().replace("0X", "0x"), trader: W.a.toLowerCase() }), tapeKey(served[0])); // case-blind
});

test("multiWalletTxs: a bundle tx (2+ wallets on one side) is split; a single wallet's tx is not", async () => {
  const { multiWalletTxs } = await import("../lib/bundleDesk.ts");
  const solo = { tx: "0xAAA", side: "buy", trader: W.a };
  const twoSidesOneWallet = [{ tx: "0xbbb", side: "buy", trader: W.a }, { tx: "0xbbb", side: "sell", trader: W.a }];
  const s = multiWalletTxs([...served, solo, ...twoSidesOneWallet, { tx: "0xccc", side: "buy" }]);
  assert.deepEqual([...s], [H]);
});

test("skipReason: a wallet that sits a run out says why; one that trades says nothing", async () => {
  const { skipReason } = await import("../lib/bundleDesk.ts");
  const R = 50_000n;
  assert.equal(skipReason("sell", { tokens: 5n, usdc: 0n }, 5n, R, "PAD"), null);
  assert.equal(skipReason("sell", { tokens: 0n, usdc: 9_000_000n }, 0n, R, "PAD"), "holds no $PAD");
  assert.match(skipReason("buy", { tokens: 0n, usdc: 50_000n }, 0n, R, "X"), /only gas money \(keeps 0\.05 USDC\)/);
  assert.match(skipReason("sell", { tokens: 0n, usdc: 0n, unread: true }, 0n, R, "X"), /couldn't be read/);
});

test("clampLeg: a slow buy's later legs never spend the gas reserve; a sell never exceeds what's held now", async () => {
  const { clampLeg, planSlow } = await import("../lib/bundleDesk.ts");
  const R = 50_000n, GAS_PER_LEG = 12_000n; // ~0.012 USDC a buy leg burns
  // 20 chunks of a 100% buy, planned from 10.05 USDC: without the clamp the last legs ask for more than is left
  let usdc = 10_050_000n;
  const plan = planSlow([usdc - R], 20, 60_000, false);
  let unclampedShort = 0;
  for (const leg of plan) {
    if (leg.amount + GAS_PER_LEG > usdc - 0n && usdc - R < leg.amount) unclampedShort++;
    const amt = clampLeg("buy", leg.amount, { usdc, tokens: 0n }, R);
    assert.ok(amt <= (usdc > R ? usdc - R : 0n));
    usdc -= amt + GAS_PER_LEG;
  }
  assert.ok(unclampedShort > 0, "the scenario must actually run past the reserve");
  assert.ok(usdc >= R - GAS_PER_LEG, "the wallet kept (about) its gas reserve");
  assert.equal(clampLeg("sell", 1_000n, { usdc: 0n, tokens: 400n }, R), 400n);
  assert.equal(clampLeg("sell", 300n, { usdc: 0n, tokens: 400n }, R), 300n);
  assert.equal(clampLeg("buy", 1_000_000n, { usdc: 40_000n, tokens: 0n }, R), 0n);
});

test("tallyLegs: landed / failed / sat out / in flight per run", async () => {
  const { tallyLegs } = await import("../lib/bundleDesk.ts");
  assert.deepEqual(tallyLegs([{ phase: "done" }, { phase: "failed" }, { phase: "skipped" }, { phase: "selling" }, { phase: "done" }]), { landed: 2, failed: 1, skipped: 1, working: 1 });
});

test("isCapacityRefusal: resend only what a node refused for capacity, never a definite rejection", async () => {
  const { isCapacityRefusal } = await import("../lib/bundleDesk.ts");
  for (const m of ["rate limit exceeded", "HTTP 429 Too Many Requests", "Failed to fetch", "The operation was aborted due to timeout", "503 Service Unavailable", "capacity exceeded", "Request exceeds defined limit"]) assert.ok(isCapacityRefusal(m), m);
  for (const m of ["nonce too low", "insufficient funds for gas * price + value", "execution reverted", "replacement transaction underpriced", "rate limit: nonce too low", "exceeds block gas limit"]) assert.ok(!isCapacityRefusal(m), m);
});

// Source guards for the browser-only money path (viem + wallet clients can't run under node --test).
test("client guards: no silent 0 balances, capacity resends, fresh sizing, per-wallet keys on every tape", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const eng = src("lib/client/arcWalletBundle.ts");
  const read = eng.slice(eng.indexOf("export async function readBundlePositions"), eng.indexOf("export async function readBundlePositionsAll"));
  assert.ok(!/catch\(\(\) => 0n\)/.test(read), "a failed balance read must not come back as 0");
  assert.match(read, /ok: false/);
  const send = eng.slice(eng.indexOf("async function sendEverywhere"), eng.indexOf("async function broadcast"));
  assert.match(send, /isCapacityRefusal/);
  assert.match(send, /attempt < 4/);
  const desk = src("components/bundle/BundleTradeDesk.tsx");
  assert.match(desk, /clampLeg\(side, leg\.amount/, "slow legs are clamped to the wallet's balance at the time");
  assert.match(desk, /if \(first\) \{[\s\S]{0,400}readBundlePositions/, "the first bulk job re-reads balances at click time");
  assert.match(desk, /skipReason\(job\.side/, "every wallet that sits a run out gets a reason");
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /readBundlePositionsAll\(token/, "recover retries unread wallets");
  assert.match(dash, /unread: true/);
  assert.match(dash, /retryFailed/);
  for (const p of ["components/bundle/BundleMarket.tsx", "app/(site)/terminal/[address]/page.tsx", "app/(site)/token/[address]/TokenPageClient.tsx"]) {
    assert.ok(!/key: \(t\) => `\$\{t\.txHash\.toLowerCase\(\)\}:(\$\{t\.venue\}:)?\$\{t\.side\}:\$\{t\.tokenAmount\}`/.test(src(p)), `${p}: tape key must include the wallet`);
    assert.match(src(p), /tapeKey/);
  }
  const idx = src("lib/server/tradeIndexer.ts");
  assert.match(idx, /multiWalletTxs\(trades/);
  assert.match(idx, /dedupeTape\(readTrades/);
  assert.match(src("lib/server/arcLauncherRead.ts"), /multiWalletTxs\(trades\)/);
});

test("read batches fit the site's Arc proxy (64 KiB body cap): a 100+ wallet Recover was refused 413", async () => {
  const { readFileSync } = await import("node:fs");
  const { encodeFunctionData, erc20Abi, parseAbi } = await import("viem");
  const eng = readFileSync(new URL("../lib/client/arcWalletBundle.ts", import.meta.url), "utf8");
  const bytes = Number(/READ_BATCH_BYTES = ([\d_]+)/.exec(eng)[1].replaceAll("_", ""));
  assert.match(eng, /batchSize: READ_BATCH_BYTES/);
  const cap = Number(/readJsonCapped\(req, ([\d_]+)\)/.exec(readFileSync(new URL("../app/api/arc/rpc/route.ts", import.meta.url), "utf8"))[1].replaceAll("_", ""));
  const mc = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])"]);
  const call = { target: "0x3600000000000000000000000000000000000000", allowFailure: true, callData: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [W.a] }) };
  const body = (n) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: "0xcA11bde05977b3631167028862bE2a173976CA11", data: encodeFunctionData({ abi: mc, functionName: "aggregate3", args: [Array(n).fill(call)] }) }, "latest"] }).length;
  // viem (actions/public/call.js shouldSplitBatch): a batch closes once Σ(raw calldata hex) > batchSize*2, i.e. at most
  // batchSize/36 balanceOf calls (36-byte calldata) - the smallest call, so the most calls and the biggest body per batch
  const viem = readFileSync(new URL("../node_modules/viem/_esm/actions/public/call.js", import.meta.url), "utf8");
  assert.match(viem, /size \+ \(data\.length - 2\)/);
  assert.match(viem, /return size > batchSize \* 2;/);
  const calls = (b) => Math.floor(b / 36);
  assert.ok(body(calls(bytes)) < cap, `a full batch fits the proxy (${body(calls(bytes))} < ${cap})`);
  assert.ok(body(calls(28_000)) > cap, "the 28_000 setting still sent bodies past the cap (the live 413)");
  assert.ok(body(calls(65_536)) > cap, "and the original 65_536 did");
});

test("3% bundle fee (2026-10-29): fixed-2% contracts get the difference topped up; every disclosure says 3%", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const m = await import("../lib/arcWalletBundle.ts");
  // ArcBundleBuyRouter / ArcBundleFunder: immutable BUNDLE_FEE_BPS_PER_10 = 200 on chain
  for (const c of ["ArcBundleBuyRouter.sol", "ArcBundleFunder.sol"]) assert.match(readFileSync(new URL(`../../contracts/src/arc/${c}`, import.meta.url), "utf8"), /BUNDLE_FEE_BPS_PER_10 = 200/);
  const sum = 100_000_000n, n = 10; // 100 USDC over 10 wallets
  const onchain = (sum * 200n) / 10_000n;
  assert.equal(m.bundleFeeOf(sum, n) - onchain, 1_000_000n, "the 1% the contract doesn't take is the top-up");
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /contractFeeShortfall\(router, sumUsdc, recipients\.length\)/, "the one-tx router buy tops up");
  assert.match(eng, /contractFeeShortfall\(funder, sum, live\.length\)/, "the funder tops up");
  assert.match(eng, /topUpError: await payFeeTopUp\(p\.owner, topUp\)/);
  assert.match(eng, /topUpError: await payFeeTopUp\(owner, topUp\)/);
  // the trade/swap routers take the order's feeBps (floor 2%/10, max 20%): the 3% passes as is
  assert.match(eng, /Math\.min\(2_000, Math\.max\(p\.feeBps, 200 \* Math\.ceil\(ks\.length \/ 10\)\)\)/);
  for (const p of ["components/bundle/BundleDashboard.tsx", "components/bundle/ArcWalletBundle.tsx", "components/owner/DeployBundleRouter.tsx"]) assert.ok(!/2% per 10|2%\/10/.test(src(p)), `${p} still says 2%`);
  assert.match(src("lib/whitepaper.ts"), /key: "arc-wallet-bundle"/);
  assert.match(src("lib/whitepaper.ts"), /key: "arc-launch-bundle"/);
  assert.match(src("components/bundle/ArcBundle.tsx"), /Bundle fee \{getArcBundleFeeBps\(\) \/ 100\}%/);
});

// ElysPad 2026-11-05: "Bought from 14/101 wallets · 87 failed" - the relay's per-minute limits refused most sends and
// each refusal failed its wallet. These wordings are resent (same bytes, backoff); definite refusals are not.
test("relay capacity refusals are resent, definite refusals are not", async () => {
  const { isRetryableSend } = await import("../lib/bundleDesk.ts");
  for (const m of ["The Elysium relay is busy. Try again in a minute.", "Too many transactions from this connection in the last minute.",
    "Too many transactions from this wallet in the last minute.", "Elysium relay unavailable right now. Nothing was sent; try again shortly.",
    "HTTP request failed. Status: 429", "rate limit exceeded"]) assert.equal(isRetryableSend(m), true, m);
  for (const m of ["nonce gap: your wallet numbered this transaction 5, but Elysium's next for this address is 3", "Not enough HYPE on Elysium for this transaction and its gas.",
    "Fee below Elysium's base fee: this transaction could never be included.", "execution reverted", "insufficient funds for gas * price + value", "Wrong chain: signed for 1, Elysium is 99901."]) assert.equal(isRetryableSend(m), false, m);
});

// ── owner 2026-11-09: sell by token / HYPE ranges, a Holdings target, and a run summary in HYPE + dollars + fees ──────
const E18 = 10n ** 18n;
test("scalePrice / tokenValue: float prices become exact bigints; tiny memecoin prices don't round to 0", async () => {
  const { scalePrice, tokenValue, PRICE_SCALE } = await import("../lib/bundleDesk.ts");
  assert.equal(scalePrice(2.5, 18), 25n * 10n ** 35n); // 2.5 HYPE per token
  assert.equal(scalePrice(1e-9, 6), 10n ** 15n); // 1e-9 USDC per token = 0.001 base units, kept by the scale
  for (const bad of [0, -1, NaN, Infinity]) assert.equal(scalePrice(bad, 18), 0n, String(bad));
  assert.equal(tokenValue(4n * E18, scalePrice(2.5, 18)), 10n * E18); // 4 tokens at 2.5 = 10 HYPE
  const held = 1999991317148602499684n; // the 18-decimal balance a JS number reads back high
  assert.equal(tokenValue(held, E18 * PRICE_SCALE), held, "price 1: the value is the balance, to the wei");
  assert.equal(tokenValue(5n * E18, 0n), 0n);
});

test("parseAmount: typed amounts to base units with no JS number on the way (k/m/b, commas, extra digits dropped)", async () => {
  const { parseAmount } = await import("../lib/bundleDesk.ts");
  assert.equal(parseAmount("1,500.25", 18), 150025n * 10n ** 16n);
  assert.equal(parseAmount("2.5k", 18), 2500n * E18);
  assert.equal(parseAmount("3M", 6), 3n * 10n ** 12n);
  assert.equal(parseAmount(" 1b ", 0), 1_000_000_000n);
  assert.equal(parseAmount("0.1234567", 6), 123456n);
  assert.equal(parseAmount("1999.991317148602499684", 18), 1999991317148602499684n);
  for (const bad of ["", "abc", "-1", ".", "1e5", "1..2"]) assert.equal(parseAmount(bad, 18), null, bad);
});

test("tokenRangeAmounts: a random token amount per wallet in [min, max], capped in bigint at what it holds", async () => {
  const { tokenRangeAmounts } = await import("../lib/bundleDesk.ts");
  const w = [{ tokens: 1000n, usdc: 0n }, { tokens: 0n, usdc: 9n }, { tokens: 50n, usdc: 0n }];
  assert.deepEqual(tokenRangeAmounts(w, 100n, 300n, () => 0), [100n, 0n, 50n]); // under the min: sells all it holds
  assert.deepEqual(tokenRangeAmounts(w, 100n, 300n, () => 0.5), [200n, 0n, 50n]);
  assert.deepEqual(tokenRangeAmounts(w, 100n, 300n, () => 0.999999), [299n, 0n, 50n]);
  assert.deepEqual(tokenRangeAmounts(w, 300n, 100n, () => 0.7), [300n, 0n, 50n]); // max below min: the min
  const held = 1999991317148602499684n;
  assert.deepEqual(tokenRangeAmounts([{ tokens: held, usdc: 0n }], 10n ** 30n, 10n ** 30n), [held], "sell all = exactly the held wei, never above");
});

test("valueRangeAmounts: tokens worth a random [min, max] of the quote coin at the price, capped at holdings", async () => {
  const { valueRangeAmounts, scalePrice } = await import("../lib/bundleDesk.ts");
  const px = scalePrice(2.5, 18); // 2.5 HYPE per token
  const w = [{ tokens: 10n * E18, usdc: 0n }, { tokens: 0n, usdc: E18 }, { tokens: E18, usdc: 0n }];
  assert.deepEqual(valueRangeAmounts(w, 5n * E18, 5n * E18, px), [2n * E18, 0n, E18]); // 5 HYPE = 2 tokens; #3 holds 1
  assert.deepEqual(valueRangeAmounts(w, E18, 3n * E18, px, 18, () => 0.5), [8n * 10n ** 17n, 0n, 8n * 10n ** 17n]); // 2 HYPE
  assert.deepEqual(valueRangeAmounts(w, E18, 3n * E18, 0n), [0n, 0n, 0n], "no price: nothing is sized");
  // Arc: 6-dp USDC, a $0.000001 token, $1 each = 1M tokens
  assert.deepEqual(valueRangeAmounts([{ tokens: 5_000_000n * E18, usdc: 0n }], 1_000_000n, 1_000_000n, scalePrice(1e-6, 6)), [1_000_000n * E18]);
});

test("holdingsMatch: wallets holding within [min, max], in tokens or in quote value; open bounds; no price = none", async () => {
  const { holdingsMatch, scalePrice } = await import("../lib/bundleDesk.ts");
  const w = [{ tokens: 0n }, { tokens: 5n * E18 }, { tokens: 20n * E18 }, { tokens: 100n * E18 }];
  assert.deepEqual(holdingsMatch(w, "tokens", 5n * E18, 20n * E18), [false, true, true, false]);
  assert.deepEqual(holdingsMatch(w, "tokens", null, 5n * E18), [true, true, false, false]);
  assert.deepEqual(holdingsMatch(w, "tokens", E18, null), [false, true, true, true]);
  const px = scalePrice(2.5, 18); // values 0 / 12.5 / 50 / 250 HYPE
  assert.deepEqual(holdingsMatch(w, "value", 10n * E18, 100n * E18, px), [false, true, true, false]);
  assert.deepEqual(holdingsMatch(w, "value", 10n * E18, 100n * E18, 0n), [false, false, false, false]);
});

test("runMoney: only LANDED legs count; receipts are exact, the rest is the order (about); a sent leg counts nothing", async () => {
  const { runMoney, scalePrice } = await import("../lib/bundleDesk.ts");
  const planned = new Map([["0xa1", 10n * E18], ["0xa2", 5n * E18], ["0xa3", 7n * E18], ["0xa4", E18]]);
  const buy = runMoney([
    { address: "0xA1", phase: "done", cost: { quote: 10n * E18, fee: 3n * 10n ** 17n, gas: 10n ** 15n } },
    { address: "0xA2", phase: "done" },
    { address: "0xA3", phase: "buying" }, // sent, not landed
    { address: "0xA4", phase: "failed" },
    { address: "0xA5", phase: "skipped" },
  ], { side: "buy", planned, quoteDecimals: 18, feeBps: 300 });
  assert.deepEqual(buy, { wallets: 2, quote: 15n * E18, fee: 45n * 10n ** 16n, gas: 10n ** 15n, measured: 1, estimated: 1, unknown: 0, tokens: 0n });
  // Arc sell (6-dp USDC at $0.50): a slow run's landed chunks count in any phase; a done leg with no order is "unknown"
  const sell = runMoney([
    { address: "0xb1", phase: "done" },
    { address: "0xb2", phase: "selling", traded: 2n * E18 },
    { address: "0xb3", phase: "failed", traded: E18 },
    { address: "0xb4", phase: "done" },
    { address: "0xb5", phase: "selling" },
  ], { side: "sell", planned: new Map([["0xb1", 4n * E18]]), quoteDecimals: 6, feeBps: 300, priceX: scalePrice(0.5, 6) });
  assert.deepEqual(sell, { wallets: 4, quote: 35n * 10n ** 17n, fee: 105n * 10n ** 15n, gas: 0n, measured: 0, estimated: 3, unknown: 1, tokens: 7n * E18 });
  const noPrice = runMoney([{ address: "0xc1", phase: "done" }], { side: "sell", planned: new Map([["0xc1", E18]]), quoteDecimals: 18, feeBps: 300 });
  assert.deepEqual(noPrice, { wallets: 1, quote: 0n, fee: 0n, gas: 0n, measured: 0, estimated: 0, unknown: 1, tokens: E18 });
  assert.deepEqual(runMoney([{ address: "0xd1", phase: "selling" }, { address: "0xd2", phase: "idle" }], { side: "sell", quoteDecimals: 18, feeBps: 300 }).wallets, 0);
});

test("skipReason: a holding wallet whose size rounds to 0 is not told it holds nothing", async () => {
  const { skipReason } = await import("../lib/bundleDesk.ts");
  assert.equal(skipReason("sell", { tokens: 5n, usdc: 0n }, 0n, 0n, "X"), "size rounds to 0");
});

test("desk + results + dashboard wiring: sell ranges, Holdings target, run summary, row sell, claims card up top", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const desk = src("components/bundle/BundleTradeDesk.tsx");
  assert.match(desk, /tokenRangeAmounts\(/);
  assert.match(desk, /valueRangeAmounts\(/);
  assert.match(desk, /holdingsMatch\(/);
  assert.match(desk, /Token range/);
  assert.match(desk, /\{Q\} range/);
  assert.match(desk, /Holdings/);
  const res = src("components/bundle/BundleResults.tsx");
  assert.match(res, /runMoney\(/);
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /<BundleResults[\s\S]{0,600}money=\{\{ quote: Q, decimals: E\.decimals, quoteUsd: qUsdKnown/);
  assert.match(dash, /Claim creator fees and dividends/);
  assert.ok(dash.indexOf("Claim creator fees and dividends") < dash.indexOf("{/* Desktop table */}"), "the claims card sits above the wallet list, not under the results");
  assert.match(dash, /<BundleDividends token=\{token\}/, "Arc keeps its dividends card");
  assert.match(dash, /onClick=\{\(\) => x\.onTrade\("sell"\)\}/, "every wallet row keeps its own Sell");
  assert.match(src("lib/client/bundle/elysiumEngine.ts"), /r\.cost \? \{ cost: r\.cost \}/, "the measured cost reaches the results panel");
  // a fresh hover draw (prepared by E.preSim) skips the click-time balance read on Elysium only; Arc keeps it
  assert.match(desk, /const selfClamps = E\.chain === "elysium-mainnet";/);
  assert.match(desk, /const hot = first && selfClamps && !!job\.amounts && job\.amounts\.length === pos\.length && Date\.now\(\) - \(job\.drawnAt \?\? 0\) < 2_500;/);
  assert.match(desk, /const r = hot \? null : await readBundlePositions\(/);
  assert.match(desk, /amounts, drawnAt: amounts \? hd\?\.at : undefined/);
  for (const p of ["components/bundle/BundleTradeDesk.tsx", "components/bundle/BundleResults.tsx", "components/elysium/BundleCreatorFees.tsx", "components/elysium/BundleCollectAll.tsx"]) {
    assert.doesNotMatch(src(p), /[–—]/, `${p}: no en or em dashes`);
    assert.doesNotMatch(src(p), /Pad/, `${p}: the brand is UniPad`);
  }
});
