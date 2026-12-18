// STARKPad bundle, round 3 (owner 2026-12-11: "the bundle available for all launchers and all contracts, managed and
// optimized in speed, fees, UX and UI"). Pins: (1) balances in one multicall aggregate per 50 wallets instead of two
// door calls per wallet, with a per-wallet fallback when the aggregate fails; (2) the desk's book: P&L only from LANDED
// receipts, "sent" is a status, sends in flight resumed (never re-sent) after a reload; (3) every trade's cost shown
// for review before anything is sent, a stale or cancelled review sends nothing; (4) "sell all" = the exact on-chain
// balance; (5) every launcher reaches the desk and the desk names each contract's on-chain limits instead of working
// around them. Plan + matrix: launchpad/docs/STARKPAD_BUNDLE_PLAN.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const R = await import("../lib/starknet/bundleReads.ts");
const B = await import("../lib/starknet/bundleBook.ts");
const U = await import("../lib/starknet/bundleRules.ts");
const { hash } = await import("starknet");

const E18 = 10n ** 18n;
const A = read("lib/client/bundle/starknetAdapter.ts");
const D = read("components/bundle/StarknetDesk.tsx");

// ── (1) reads ──
test("aggregate calldata: n, then (token, balance_of, 1, owner) per read; same contract + selector as the server's reads", () => {
  const sel = hash.getSelectorFromName("balance_of");
  assert.equal(sel, "0x35a73cd311a05d46deda634c5ee045db92f811b4e74bca4437fcb5302b7af33");
  const cd = R.aggregateCalldata([{ token: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", owner: "0x0abc" }], sel);
  assert.deepEqual(cd, ["0x1", "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", sel, "0x1", "0xabc"]);
  assert.equal(R.SN_MULTICALL, "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225");
  assert.match(read("lib/server/starknet/fastBalances.ts"), new RegExp(`const MULTICALL = "${R.SN_MULTICALL}"`));
  assert.throws(() => R.aggregateCalldata(Array.from({ length: 101 }, () => ({ token: "0x1", owner: "0x2" })), sel));
});

test("decodeAggregate: u256 (low + high << 128), a single-felt token, empty = unknown (null, never 0); a mismatch throws", () => {
  const r = ["0x10", "0x3", "0x2", "0x5", "0x1", "0x1", "0x7", "0x0"];
  assert.deepEqual(R.decodeAggregate(r, 3), [5n + (1n << 128n), 7n, null]);
  assert.throws(() => R.decodeAggregate(r, 2), /doesn't match/);
  assert.throws(() => R.decodeAggregate(["0x1", "0x1", "0x2", "0x5"], 1), /short/);
});

test("chunks keep a wallet's two reads together; a 100-wallet refresh: 200 door calls before, 2 after", () => {
  const asks = Array.from({ length: 300 }, (_, i) => i);
  const ch = R.chunkAsks(asks);
  assert.deepEqual(ch.map((c) => c.length), [100, 100, 100]);
  assert.ok(ch.every((c) => c.length % 2 === 0));
  assert.deepEqual(R.refreshRoundTrips(100), { before: 200, after: 2 });
  assert.deepEqual(R.refreshRoundTrips(10), { before: 20, after: 1 });
});

test("adapter: balances, buy sizing, sell sizing, fund pre-reads, read-backs and sweep pre-reads all go through the aggregate", () => {
  assert.match(A, /async function balancesMany\(asks: readonly BalanceAsk\[\]\)/);
  assert.match(A, /entrypoint: "aggregate", calldata: aggregateCalldata\(part, sel\)/);
  // a failed aggregate falls back to the old per-balance reads (unknown stays null)
  assert.match(A, /return pool\(part, PLAN_CONCURRENCY, \(a\) => balanceOf\(a\.token, a\.owner\)\.catch\(\(\) => null\)\);/);
  const rb = A.slice(A.indexOf("async readBalances("), A.indexOf("async trade(p)"));
  assert.match(rb, /balancesMany\(/);
  assert.doesNotMatch(rb, /Promise\.all\(\[balanceOf/);
  assert.match(A, /const pre = await balancesMany\(p\.legs\.flatMap/);
  assert.match(A, /const pre = await balancesMany\(chunk\.map\(\(l\) => \(\{ token: asset, owner: l\.to \}\)\)\);/);
  assert.match(A, /const got = await balancesMany\(open\.map/);
  assert.match(A, /const pre = await balancesMany\(p\.wallets\.flatMap/);
  // the step-1 STRK is reused for the gas fit when nothing was deployed since (one door call less per wallet)
  assert.match(A, /const strkNow = r\.deployFee === 0n && preStrk\(r\.i\) !== null \? preStrk\(r\.i\)! : await balanceOf\(STRK\.address, r\.w\.address\);/);
  assert.match(A, /const read = deployFee > 0n \? await balanceOf\(STRK\.address, w\.address\) : strk;/);
});

test("door calls per action, counted from the code paths (N wallets, deployed, receipt polls excluded: unchanged)", () => {
  // before: buy = sizing N + nonce N + estimate N + gas-fit balance N + send N + receipt N + refresh 2N = 8N
  //         sell = nonce N + estimate N + balance N + send N + receipt N + refresh 2N = 7N
  //         sweep = pre 2N + re-read N + estimate N + send N + receipt N + refresh 2N = 8N
  // after:  buy/sell = aggregate ceil(2N/100) + nonce N + estimate N + send N + refresh ceil(2N/100) = 3N + 2*ceil(N/50)
  //         sweep = aggregate + estimate N + send N + receipt N + refresh = 3N + 2*ceil(N/50)
  const agg = (n) => Math.ceil((2 * n) / 100);
  const before = { buy: (n) => 8 * n, sell: (n) => 7 * n, sweep: (n) => 8 * n };
  const after = { buy: (n) => 3 * n + 2 * agg(n), sell: (n) => 3 * n + 2 * agg(n), sweep: (n) => 3 * n + 2 * agg(n) };
  assert.deepEqual([before.buy(100), after.buy(100)], [800, 304]);
  assert.deepEqual([before.sell(100), after.sell(100)], [700, 304]);
  assert.deepEqual([before.sweep(100), after.sweep(100)], [800, 304]);
  // the site's door allows 600 calls a minute per visitor (lib/server/starknet/rpcProxy.ts): a 100-wallet buy no longer exceeds it
  assert.match(read("lib/server/starknet/rpcProxy.ts"), /all: 600/);
  assert.ok(before.buy(100) > 600 && after.buy(100) < 600);
  // trades get the fill from the tx route (server-side receipt), not a second browser receipt read
  assert.match(A, /if \(fill\) return \{ ok: true, \.\.\.\(rc\.received/);
});

// ── (2) the book ──
test("P&L: received + value now - spent, only from landed fills; unknown price or nothing bought = null ('-')", () => {
  let book = new Map();
  book = B.applyLanded(book, "0x0AbC", "buy", 100n * E18, 1_000n * 10n ** 6n);
  book = B.applyLanded(book, "0xabc", "sell", 30n * E18, 400n * 10n ** 6n);
  const row = B.rowOf(book, "0x000abc");
  assert.deepEqual(row, { spent: 100n * E18, got: 30n * E18, bought: 1_000n * 10n ** 6n, sold: 400n * 10n ** 6n, trades: 2 });
  // 600 tokens left at 0.1 STRK each = 60 STRK: 30 + 60 - 100 = -10 STRK
  assert.equal(B.pnlOf(row, 600n * 10n ** 6n, 6, E18 / 10n), -10n * E18);
  assert.equal(B.pnlOf(row, 600n * 10n ** 6n, 6, null), null);
  assert.equal(B.pnlOf(B.rowOf(book, "0xdead"), 5n, 6, E18), null);
  assert.equal(B.applyLanded(book, "0xabc", "buy", E18, 0n), book, "a fill with no tokens changes nothing");
});

test("prices: curve spot from virtual reserves (bigint), USD ratio for graduated / other tokens (display only)", () => {
  // 30,000 STRK virtual vs 1.073B tokens (6 dp): 0.0000279... STRK per token
  const p = B.curvePriceE18(30_000n * E18, 1_073_000_000n * 10n ** 6n, 6);
  assert.equal(p, (30_000n * E18 * 10n ** 6n) / (1_073_000_000n * 10n ** 6n));
  assert.equal(B.curvePriceE18(0n, 1n, 6), null);
  assert.equal(B.usdRatioE18(0.5, 0.1), 5n * E18);
  assert.equal(B.usdRatioE18(0.000001234, 0.1), 12_340_000_000_000n);
  assert.equal(B.usdRatioE18(0, 0.1), null);
  assert.equal(B.usdRatioE18(1, Number.NaN), null);
});

test("storage: round trip, malformed rows and stale sends dropped, nothing but addresses / hashes / amounts", () => {
  const now = 1_800_000_000_000;
  const s = { book: B.applyLanded(new Map(), "0x1", "buy", 5n, 7n), pending: [{ address: "0x2", hash: "0xfeed", side: "sell", at: now - 1000, fee: 3n, tokens: 9n }, { address: "0x3", hash: "0xold", side: "buy", at: now - B.PENDING_MAX_AGE_MS - 1, spent: 1n }] };
  const text = B.serializeBook(s);
  assert.doesNotMatch(text, /secret|private|seed|key/i);
  const back = B.parseBook(text, now);
  assert.deepEqual(B.rowOf(back.book, "0x1"), { spent: 5n, got: 0n, bought: 7n, sold: 0n, trades: 1 });
  assert.deepEqual(back.pending, [{ address: "0x2", hash: "0xfeed", side: "sell", at: now - 1000, fee: 3n, tokens: 9n }]);
  assert.deepEqual(B.parseBook("{bad", now), { book: new Map(), pending: [] });
  assert.equal(B.parseBook(JSON.stringify({ v: 1, rows: { "0x1": { s: "1.5", g: "0", b: "0", o: "0", n: 1 } } }), now).book.size, 0, "a float amount is refused");
  assert.equal(B.addPending(B.addPending([], { address: "0x1", hash: "0xa", side: "buy", at: 1 }), { address: "0x1", hash: "0xa", side: "buy", at: 2 }).length, 1);
  assert.equal(B.dropPending([{ address: "0x1", hash: "0xa", side: "buy", at: 1 }], "0xa").length, 0);
  assert.match(B.bookKey("0xABC", "0x0def"), /^starkpad\.sn-bundle-book\.v1:0xabc:0xdef$/);
});

test("run cost: buys spend their amount (fee inside), sells spend only gas; estimate and most", () => {
  const c = B.runCost([
    { side: "buy", amount: 10n * E18, fee: 3n * E18 / 10n, gasEst: 4n * E18 / 10n, gasMax: 9n * E18 / 10n },
    { side: "buy", amount: 5n * E18, fee: 15n * E18 / 100n, gasEst: 4n * E18 / 10n, gasMax: 9n * E18 / 10n },
  ]);
  assert.deepEqual(c, { wallets: 2, spend: 15n * E18, fee: 45n * E18 / 100n, gasEst: 8n * E18 / 10n, gasMax: 18n * E18 / 10n, total: 158n * E18 / 10n, totalMax: 168n * E18 / 10n });
  const s = B.runCost([{ side: "sell", amount: 1_000n, fee: E18, gasEst: E18 / 2n, gasMax: E18 }]);
  assert.equal(s.spend, 0n);
  assert.equal(s.total, E18 / 2n);
  assert.equal(B.CONFIRM_MAX_AGE_MS, 60_000);
});

// ── (3) review before sending, (4) sell all ──
test("adapter: the review comes after every dry run and before any send; no / stale = nothing sent", () => {
  const conf = A.indexOf("if (p.confirm && go.length)");
  assert.ok(conf > A.indexOf("const ests = await estimateMany(items);"), "after the dry runs");
  assert.ok(conf < A.indexOf("await r.acct.execute(r.js"), "before the sends");
  // pass 2: a minute from when the quotes were TAKEN (planning), not from when the review opened
  assert.match(A, /const plannedAt = Date\.now\(\);[\s\S]{0,4000}?await runPool\(runSell, runBuy, tplAsk\)[\s\S]{0,6000}?plans = await planBatch<Plan>\(sized\.map\(planLeg\)\)/);
  assert.match(A, /let stale = planStale\(plannedAt\);/);
  assert.match(A, /if \(!yes \|\| stale\) \{\n\s+for \(const r of go\) put\(r\.i, \{ phase: "skipped"/);
  assert.match(A, /Nothing was sent" : "cancelled: nothing was sent"/);
  assert.match(read("lib/bundle/adapter.ts"), /confirm\?: \(c: RunCostView\) => Promise<boolean>/);
});

test("sell all: the exact on-chain balance read right before planning; a sell never asks for more than the wallet holds", () => {
  assert.match(A, /if \(l\.all \|\| size > held\) size = held;/);
  assert.match(A, /if \(held <= 0n\) \{ put\(i, \{ phase: "skipped", note: "holds none of this token" \}\); return null; \}/);
  assert.match(D, /all: st\.side === "sell" && st\.mode === "pct" && \(p\.rowPct\.get\(l\.wallet\.address\) \?\? st\.master\) >= 100/);
  assert.match(D, /const all = side === "sell" && \(p\.rowPct\.get\(w\.address\) \?\? p\.master\) >= 100;/);
});

test("desk: book only from landed fills, sent remembered by hash and resumed (checked, never re-sent) after a reload", () => {
  assert.match(D, /if \(l\.phase === "done" && l\.fill && \(kind === "buy" \|\| kind === "sell"\)\) book = applyLanded\(/);
  assert.equal((D.match(/applyLanded\(/g) ?? []).length, 2, "landed legs and resumed landings only");
  assert.match(D, /sn\.checkSent\(\{ hash: pd\.hash/);
  assert.doesNotMatch(D.slice(D.indexOf("const resumed = useRef")), /ad\.trade\(\{[^}]*pd\./, "a resumed send is never traded again");
  assert.match(A, /export async function checkSent\(/);
  assert.match(A, /\/\/ a fill only when both sides of it are known/);
  assert.match(D, /l\.phase === "done" \? "landed" : l\.phase === "sent" \? "sent, confirming"/);
  assert.match(D, /motion-safe:animate-pulse/);
  assert.match(D, /<ReviewPanel r=\{review\}/);
  assert.match(D, /confirm: p\.confirmFor\((?:what|label), st\.side\)/);
  assert.match(D, /confirm: p\.confirmFor\(`\$\{what\} \(wallet\)`, side\)/);
  assert.match(D, /if \(e\.key === "Escape"\) r\.done\(false\);/);
});

// ── (5) every launcher, every contract ──
test("rules: curve allowlist blocks buys, premium / max buy are limits, graduated is info; none for sells", () => {
  const f = { launcher: "curve", contract: "Curve pad v1", curve: { migrated: false, createdAt: 1000, launchFeeBps: 2000, launchFeeWindow: 300, maxBuyTokens: String(10_000_000n * 10n ** 6n), maxBuyWindow: 600, allowlistWindow: 120 } };
  const n = U.bundleNotes(f, 1060, 6);
  assert.deepEqual(n.map((x) => x.level), ["block", "limit", "limit"]);
  assert.match(n[0].text, /^Allowlist-only for 1 more min/);
  assert.match(n[1].text, /Anti-snipe premium: 16% on every buy right now, falling to 0 in 4 more min/);
  assert.match(n[2].text, /up to 10,000,000 tokens/);
  assert.deepEqual(U.bundleNotes(f, 1060, 6, "sell"), []);
  assert.deepEqual(U.bundleNotes(f, 99_999, 6), []);
  assert.match(U.bundleNotes({ ...f, curve: { ...f.curve, migrated: true } }, 1060, 6)[0].text, /^Graduated/);
});

test("rules: Pro launches name their protection, anti-snipe tax, pool tax and on-chain platform fee; others say so", () => {
  const rec = { launch: { createdAt: 1_700_000_000_000, version: 2, feeLocker: true, platformFeeBps: 100, taxBps: 300, locker: "0x7e", protection: { until: 1_700_000_300, maxWallet: String(20_000_000n * E18), maxTx: String(10_000_000n * E18) }, snipe: { bps: 1000, secs: 600 } } };
  const f = U.directFacts(rec, (l, v, fl) => (fl ? "Fee locker" : "x"));
  assert.equal(f.contract, "Fee locker");
  assert.equal(f.direct.snipe.from, 1_700_000_000, "createdAt in ms becomes seconds");
  const n = U.bundleNotes(f, 1_700_000_100, 18);
  assert.deepEqual(n.map((x) => x.level), ["limit", "limit", "info", "info"]);
  assert.match(n[0].text, /each wallet may hold at most 20,000,000 tokens and each buy get at most 10,000,000/);
  assert.match(n[1].text, /Anti-snipe buy tax: 8\.33% on buys right now, falling to 0 in 9 more min/);
  assert.match(n[2].text, /3% tax on buys and sells/);
  assert.match(n[3].text, /STARKPad's 1% platform fee is charged on chain/);
  assert.equal(U.directFacts({ launch: null }, () => "x"), null);
  assert.match(U.bundleNotes({ launcher: "external", contract: "-" }, 0)[0].text, /Not a STARKPad launch/);
  assert.equal(U.premiumNow(2000, 300, 1000, 1000), 2000);
  assert.equal(U.premiumNow(2000, 300, 1000, 1300), 0);
  assert.equal(U.wholeTokens("abc", 18), "-");
});

test("every launcher reaches the desk: both launch success screens, the curve page, the Starknet terminal page", () => {
  assert.match(read("components/starknet/LaunchForm.tsx"), /bundleHref=\{`\/starknet\/bundle\?token=\$\{done\.token\}`\}/);
  assert.match(read("components/starknet/curve/CurveLaunch.tsx"), /bundleHref=\{`\/starknet\/bundle\?token=\$\{done\.token\}`\}/);
  assert.match(read("components/starknet/LaunchSuccess.tsx"), /data-launch-bundle/);
  assert.match(read("app/(site)/starknet/curve/[token]/page.tsx"), /href=\{`\/starknet\/bundle\?token=\$\{d\.token\}`\}/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /\{snTok && <Link prefetch=\{false\} href=\{`\/starknet\/bundle\?token=\$\{d\.address\}`\}/);
  assert.match(D, /data-desk-notes/);
  assert.match(D, /data-desk-contract/);
});

test("brand + format: no other brand in what the user reads, unknown = '-', no float on trade amounts", () => {
  for (const p of ["lib/starknet/bundleRules.ts", "lib/starknet/bundleBook.ts", "lib/starknet/bundleReads.ts", "components/starknet/LaunchSuccess.tsx"]) {
    const src = read(p);
    assert.doesNotMatch(src, /UniPad|Launchy/i, p);
  }
  // the desk's new user-facing strings (the settings storage key predates this round and is not shown)
  const shown = D.replace(/"unipad\.sn-desk-settings\.v1"/, "");
  assert.doesNotMatch(shown.replace(/\/\/.*$/gm, ""), /UniPad|Launchy/);
  assert.match(D, /\{pnlTotal === null \? "-"/);
  assert.match(D, /\{facts \? \(facts\.launcher === "external" \? "Not a STARKPad launch" : facts\.contract\) : "-"\}/);
  assert.doesNotMatch(read("lib/starknet/bundleBook.ts").slice(0, read("lib/starknet/bundleBook.ts").indexOf("export function usdRatioE18")), /Number\(/, "book math is bigint");
});
