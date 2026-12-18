// SEPARATE TRANSACTIONS BY DEFAULT (owner 2026-10-29): "they look like all from one wallet .. wallets must be shown
// separately". Outside indexers (Dexscreener, GeckoTerminal, Arcscan) name tx.from as the trader, so one batched bundle tx
// always reads as ONE trader. By default every bundle wallet signs and sends its OWN swap; one transaction is opt-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTransactionAddress, encodeFunctionData, parseAbi, keccak256, toHex } from "viem";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("runLegsBulk goes per wallet unless oneTx is asked for; outside tokens too", () => {
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /if \(p\.oneTx && p\.feeBps > 0\) \{/);
  assert.ok(!/if \(p\.feeBps > 0\) \{\n\s+try \{\n\s+const one = await oneTxBulk/.test(eng), "the old always-one-tx gate is gone");
  assert.match(eng, /const one = p\.oneTx \? await oneTxSwapBulk/);
  assert.equal((eng.match(/reportBundleFallback\("buy fee transfer", e\)/g) ?? []).length, 2, "a buy's 3% fee transfer is never dropped silently");
});

test("every caller defaults to separate transactions; the batched router buy is opt-in", () => {
  const dash = src("components/bundle/BundleDashboard.tsx");
  // separate unless this browser chose "one" (read after mount since the page is server-rendered, 2026-11-11)
  assert.match(dash, /useState<"separate" \| "one">\("separate"\)/);
  assert.match(dash, /if \(localStorage\.getItem\("bundle:txmode"\) === "one"\) setTxModeState\("one"\)/);
  assert.match(dash, /if \(oneTx && liveRouter && canAtomic\(liveRouter, legs\.length\)\)/);
  // (the fee through feeOf: the chain's flat rate when it has one, Elysium 1% since 2026-11-09, else bundleFeeBps)
  assert.match(dash, /feeBps: feeOf\(positions\.length\), oneTx, referrer, onLeg: merge/);
  assert.match(src("components/bundle/BundleTradeDesk.tsx"), /oneTx: p\.txMode === "one"/);
  assert.match(src("components/bundle/BundleTradeDesk.tsx"), /show it as one trader/);
  assert.match(src("components/bundle/BundleAutoOrders.tsx"), /oneTx: p\.oneTx/);
  assert.match(src("components/bundle/ArcWalletBundle.tsx"), /if \(oneTx && liveRouter && canAtomic\(liveRouter, bundleLegs\.length\)\)/);
});

test("the per-wallet engine's transactions come FROM each wallet: 5 wallets sign 5 swaps, 5 distinct senders", async () => {
  // the engine signs with privateKeyToAccount(leg.secret).signTransaction (signTx); the sender IS the leg's wallet
  const abi = parseAbi(["function v4Sell(address venue,address token,uint256 amountIn,uint256 minOut,address to,uint256 deadline)"]);
  const senders = new Set();
  for (let i = 0; i < 5; i++) {
    const secret = keccak256(toHex(`bundle-wallet-${i}`));
    const a = privateKeyToAccount(secret);
    const raw = await a.signTransaction({ chainId: 5042, type: "eip1559", to: "0x1846B10291c0FC833f804b720336bd712b5D9bea", nonce: 3, gas: 400_000n, maxFeePerGas: 26_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, value: 0n,
      data: encodeFunctionData({ abi, functionName: "v4Sell", args: ["0x5acC37E70b1eBbc567260470d3762960703323a5", "0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B", 1n, 0n, a.address, 9_999_999_999n] }) });
    const from = await recoverTransactionAddress({ serializedTransaction: raw });
    assert.equal(from, a.address);
    senders.add(from);
  }
  assert.equal(senders.size, 5);
  assert.match(src("lib/client/arcWalletBundle.ts"), /const tx = \(to: Address, data: Hex, gas: bigint, value = 0n\) => signTx\(p\.leg\.secret,/, "signLeg signs with the leg's own key");
});

test("Results: N wallets · N txs · K blocks (one shared hash = batched, distinct = separate senders)", async () => {
  const { register } = await import("node:module");
  register(new URL("./alias-hook.mjs", import.meta.url));
  const { landedSpread } = await import("../lib/bundleDesk.ts");
  const sep = [1, 2, 3, 4, 5].map((i) => ({ phase: "done", hash: `0x${String(i).repeat(64)}`, block: 28402060 + (i > 4 ? 1 : 0) }));
  assert.deepEqual(landedSpread(sep), { wallets: 5, txs: 5, blocks: 2 });
  const one = [1, 2, 3, 4, 5].map(() => ({ phase: "done", hash: `0x${"a".repeat(64)}`, block: 28402060 }));
  assert.deepEqual(landedSpread(one), { wallets: 5, txs: 1, blocks: 1 }, "the user's screenshot: 5/5 landed on one hash");
  assert.deepEqual(landedSpread([{ phase: "failed" }, { phase: "done", hash: "0xab" }]), { wallets: 1, txs: 1, blocks: 0 });
  assert.match(src("components/bundle/BundleResults.tsx"), /\{sp\.wallets\} wallet/);
});

test("funding pays each wallet its own transfer by default (waves of 16); Multicall3 only in one-transaction mode", () => {
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /if \(p\.batched\) for \(let s = 0; s < live\.length; s \+= FANOUT_PER_TX\)/);
  assert.match(eng, /if \(!p\.batched\) for \(const i of live\) txs\.push/);
  assert.match(eng, /export const FANOUT_WAVE = 16;/);
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.equal((dash.match(/batched: oneTx/g) ?? []).length, 3, "fund only, fund & buy over 100, cross-chain");
});

test("referrals: 20% of every bundle fee to the bound referrer, in the same fee tx; never self or a bundle wallet", async () => {
  const { referralSplit, BUNDLE_REFERRAL_PCT } = await import("../lib/bundleDesk.ts");
  assert.equal(BUNDLE_REFERRAL_PCT, 20);
  assert.deepEqual(referralSplit(30_000n, true), { platform: 24_000n, referral: 6_000n }, "3% fee on 1 USDC: 0.024 + 0.006");
  assert.deepEqual(referralSplit(30_000n, false), { platform: 30_000n, referral: 0n });
  assert.deepEqual(referralSplit(7n, true), { platform: 6n, referral: 1n }, "dust: platform + referral == fee, always");
  for (const fee of [1n, 99n, 12_345n, 10n ** 9n]) { const s = referralSplit(fee, true); assert.equal(s.platform + s.referral, fee); }
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /export function feeCall\(fee: bigint, referrer\?: Address \| null\)/);
  assert.match(eng, /functionName: "aggregate3Value", args: \[calls\] \}\), value: \(platform \+ referral\) \* 10n \*\* 12n, gas: FEE_SPLIT_GAS/);
  assert.equal((eng.match(/feeCall\(/g) ?? []).length, 5, "definition + buy/sell fee on both per-wallet paths");
  assert.match(eng, /if \(owner && r === owner\.toLowerCase\(\)\) return null;/);
  assert.match(eng, /if \(wallets\.some\(\(w\) => w\.address\.toLowerCase\(\) === r\)\) return null;/);
  const fund = src("lib/client/bundleFund.ts");
  assert.match(fund, /note: "referral share"/);
  assert.match(fund, /reportRelayBridge\(\{ trader: p\.payer, requestId: p\.cq\.quote\.requestId \}\)/);
  assert.match(src("app/api/referral/route.ts"), /url\.searchParams\.get\("referrer-of"\)/);
  assert.match(src("components/bundle/BundleTradeDesk.tsx"), /sellFromWallet\(p\.token, l, amount, p\.feeBps, undefined, p\.referrer\)/);
});

test("a pasted POOL address loads its token (0x6a3b…1e02 = the USDC/ARGUS pool); /bundle is in the nav with a landing state", () => {
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /export async function resolvePastedToken/);
  assert.match(eng, /functionName: "token0"/);
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /That's the \$\{r\.pool\.pair\} pool - loaded its token/);
  assert.match(dash, /Bundle any Arc token/);
  assert.match(dash, /bundle:recent/);
  assert.match(src("components/Nav.tsx"), /\{ href: "\/bundle", label: "Bundle" \}/);
  assert.ok(!/"\/bundle":/.test(src("scripts/nav-coverage.test.mjs")), "no longer exempt from the nav");
});

test("fund amounts: equal, random in range, custom (in order or by address)", async () => {
  const { fundAmounts } = await import("../lib/bundleDesk.ts");
  const W = ["0x" + "a".repeat(40), "0x" + "b".repeat(40), "0x" + "c".repeat(40)].map((address) => ({ address }));
  assert.deepEqual(fundAmounts("equal", W, { each: "2.5" }), [2_500_000n, 2_500_000n, 2_500_000n]);
  const rnd = fundAmounts("random", W, { min: "1", max: "3" }, (() => { const xs = [0, 0.5, 0.999999]; let i = 0; return () => xs[i++]; })());
  assert.deepEqual(rnd, [1_000_000n, 2_000_000n, 2_999_998n]);
  for (const v of fundAmounts("random", W, { min: "1", max: "3" })) assert.ok(v >= 1_000_000n && v <= 3_000_000n);
  assert.deepEqual(fundAmounts("custom", W, { custom: "1\n2\n" }), [1_000_000n, 2_000_000n, 0n], "a wallet with no line is not funded");
  assert.deepEqual(fundAmounts("custom", W, { custom: `${"0x" + "C".repeat(40)},4\n${W[0].address};1.5` }), [1_500_000n, 0n, 4_000_000n], "by address, any case");
  assert.deepEqual(fundAmounts("equal", W, { each: "abc" }), [0n, 0n, 0n]);
  assert.match(src("components/bundle/BundleDashboard.tsx"), /fundAmounts\(fundMode, fundTargets/);
});

test("per-wallet ledger: average cost, realized P&L per sell (USDC and %), CSV", async () => {
  const { walletLedger, ledgerCsv } = await import("../lib/bundleDesk.ts");
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40);
  const t = (time, side, usd, tok, trader, h) => ({ time, side, baseAmount: usd, tokenAmount: tok, trader, txHash: "0x" + h.repeat(64) });
  const { rows, byWallet } = walletLedger([
    t(1, "buy", 10, 1000, A, "1"), t(2, "buy", 30, 1000, A, "2"), // avg 0.02 / token
    t(3, "sell", 30, 1000, A, "3"),                                 // basis 20 → +10 (50%)
    t(4, "sell", 5, 500, B, "4"),                                   // nothing bought in view: unknown
  ]);
  const a = byWallet.get(A);
  assert.equal(a.held, 1000); assert.equal(a.cost, 20); assert.equal(a.avgEntry, 0.02); assert.equal(a.realized, 10);
  assert.equal(rows[0].txHash, "0x" + "4".repeat(64), "newest first");
  assert.equal(rows[1].realized, 10); assert.equal(rows[1].realizedPct, 50);
  assert.equal(rows[0].realized, null, "a sell with no known cost has no P&L, not a fake one");
  const only = walletLedger([t(1, "buy", 1, 1, A, "1"), t(2, "buy", 1, 1, B, "2")], new Set([B]));
  assert.equal(only.rows.length, 1);
  const csv = ledgerCsv(rows, "PAD").split("\n");
  assert.equal(csv[0], "time_utc,wallet,side,amount_PAD,usdc,price_usdc,realized_pnl_usdc,realized_pnl_pct,tx");
  assert.equal(csv.length, 5);
  assert.match(csv[2], /,sell,1000\.0000,30\.000000,0\.030000000000,10\.000000,50\.00,0x3{64}$/);
});

test("history + P&L are wired: trade rows with tx links and realized P&L, CSV, per-wallet realized/avg entry, selection totals", () => {
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /walletLedger\(trades, walletSet\)/);
  assert.match(dash, /<BundleHistory rows=\{selected\.size \?/);
  assert.match(dash, /real\. \{fmtUsd\(r\.realized\)\}/);
  assert.match(dash, /cost \$\{f\(basis\)\} · unrealized \$\{f\(unreal\)\} · realized \$\{f\(real\)\}/);
  assert.match(dash, /<Stat label="Realized"/);
  const h = src("components/bundle/BundleHistory.tsx");
  assert.match(h, /Export CSV/);
  assert.match(h, /href=\{`\$\{EXPLORER\}\$\{r\.txHash\}`\}/);
});

test("token page: no bulk-buy panel for anyone; the deployer (launcher creator, server-read) gets the bundle panel", () => {
  const page = src("app/(site)/token/[address]/TokenPageClient.tsx");
  assert.ok(!/<EvmBulkBuy /.test(page), "bulk buy removed");
  assert.ok(!/<BundleSpotlight /.test(page));
  assert.match(page, /<DeployerBundlePanel chain=\{chain\} token=\{token\.address\} symbol=\{token\.symbol\} creator=\{token\.creator\}( priceUsd=\{token\.priceUsd\} quoteUsd=\{qUsd \|\| 1\})? \/>/);
  const panel = src("components/bundle/DeployerBundlePanel.tsx");
  assert.match(panel, /const isDeployer = !!address && !!creator && address\.toLowerCase\(\) === creator\.toLowerCase\(\);/);
  assert.match(panel, /if \(!isDeployer\) return null;/);
  assert.match(panel, /runLegsBulk\(\{ token: getAddress\(token\), side, legs: legsIn, feeBps: bundleFeeBps\(wallets\?\.length \?\? legsIn\.length\), referrer, onLeg: setLegs \}\)/, "separate tx (no oneTx), with referral");
  assert.match(panel, /href=\{dash\}/);
});
