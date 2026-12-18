// STARKPad launcher v8 in the app (lib/starknet/launcherV8/*; docs/STARKPAD_LAUNCHER_ALL_IN_ONE_SPEC.md), offline:
// calldata golden vectors in the Cairo Serde layout, the bounds pinned to the contracts' constants (read from
// cairo/starkpad_v8/src), the fee / split math wei-exact incl. STARKPad's 10% and rounding, the disclosures, the
// dashboard actions' calls, the reserve airdrop paste box, and the sign policy's v8 entry points.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const A = await import("../lib/starknet/launcherV8/abi.ts");
const C = await import("../lib/starknet/launcherV8/calls.ts");
const R = await import("../lib/starknet/launcherV8/rules.ts");
const CFG = await import("../lib/starknet/launcherV8/config.ts");
const SP = await import("../lib/starknet/signPolicy.ts");
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const cairo = (f) => read(`cairo/starkpad_v8/src/${f}`);
const konst = (src, name) => { const m = src.match(new RegExp(`const ${name}: \\w+ = ([0-9_]+);`)); assert.ok(m, name); return Number(m[1].replace(/_/g, "")); };
const E18 = 10n ** 18n;
const Q128 = 1n << 128n;

const CONFIG = { creatorShareBps: 1000, creatorShareCapBps: 1000, snipePlatformBps: 5000, snipeCreatorBps: 5000, snipeDest: 0, buyTaxCapBps: 500, totalCostCapBps: 1000, reserveCapBps: 2000, openingCapBps: 1000, creatorDelay: 172800, platformDelay: 172800 };
const LIMITS = {
  config: CONFIG, defaultTiers: [{ mcapUsd: 0, maxWalletBps: 200, maxTxBps: 0 }, { mcapUsd: 10_000, maxWalletBps: 150, maxTxBps: 0 }, { mcapUsd: 50_000, maxWalletBps: 10_000, maxTxBps: 0 }],
  feeMinBps: 0, feeMaxBps: 600, platformRecipient: "0x99", locker: "0x1000", protocol: ["0x2000", "0x2001"],
  quoteAllowed: true,
};
const CTX = { creator: "0xc0ffee", quote: "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", platformFeeBps: 20, strkUsd: 0.5 };
const draft = (p = {}) => ({ ...R.defaultDraft(LIMITS), name: "Moon", symbol: "MOON", ...p });
const keys = (ps) => ps.map((p) => p.key);

test("hard caps pinned to the Cairo constants (locker_v8, token_v8)", () => {
  const L = cairo("locker_v8.cairo"), T = cairo("token_v8.cairo");
  const H = R.HARD;
  assert.equal(H.maxBuyTaxBps, konst(L, "MAX_BUY_TAX_BPS")); assert.equal(H.maxBuyTaxBps, konst(T, "MAX_BUY_TAX_BPS"));
  assert.equal(H.maxTotalCostBps, konst(L, "MAX_TOTAL_COST_BPS"));
  assert.equal(H.maxReserveBps, konst(L, "MAX_RESERVE_BPS")); assert.equal(H.maxReserveDrops, konst(L, "MAX_RESERVE_DROPS"));
  assert.equal(H.utilityTaxCapBps, konst(L, "UTILITY_TAX_CAP"));
  assert.equal(H.maxOpeningBps, konst(L, "MAX_OPENING_BPS"));
  assert.equal(H.maxOpeningLegs, konst(L, "MAX_OPENING_LEGS")); assert.equal(H.maxOpeningLegs, konst(T, "MAX_OPENING_LEGS"));
  assert.equal(H.maxSnipeBps, konst(T, "MAX_SNIPE_BPS")); assert.equal(H.maxSnipeSecs, konst(T, "MAX_SNIPE_SECS")); assert.equal(H.maxWhitelist, konst(T, "MAX_SNIPE_WHITELIST"));
  assert.equal(H.splitTotal, konst(L, "SPLIT_TOTAL_BPS")); assert.equal(H.splitMaxCreatorMarketing, konst(L, "SPLIT_MAX_CREATOR_MARKETING_BPS")); assert.equal(H.splitMinHoldersBuyback, konst(L, "SPLIT_MIN_HOLDERS_BUYBACK_BPS"));
  assert.equal(H.minBuybackPoolFeeBps, konst(L, "MIN_BUYBACK_POOL_FEE_BPS")); assert.equal(H.minBaseFeeBps, konst(L, "MIN_BASE_FEE_BPS"));
  assert.equal(H.maxPlatformFeeBps, konst(L, "MAX_PLATFORM_FEE_BPS")); assert.equal(H.impactCap, konst(L, "IMPACT_SQRT_BPS"));
  assert.equal(H.maxTiers, konst(L, "MAX_TIERS")); assert.equal(H.minTierBps, konst(L, "MIN_TIER_BPS")); assert.equal(H.maxShareBps, konst(L, "MAX_SHARE_BPS"));
  assert.equal(H.buybackIntervalSecs, konst(L, "MIN_INTERVAL"));
  // every entry point and view the app calls exists in the Cairo interfaces; none of the dropped reserve / staking ones
  const lt = L + T;
  for (const e of Object.values(A.EP).filter((e) => !["deploy_contract", "transfer", "approve"].includes(e))) assert.match(lt, new RegExp(`fn ${e}\\(`), e);
  for (const v of Object.values(A.VIEW).filter((v) => v !== "total_supply")) assert.match(lt, new RegExp(`fn ${v}\\(`), v);
  assert.match(L, /pub struct ReserveDrop \{\s*pub to: ContractAddress,\s*pub amount: u256,\s*\}/);
  assert.match(L, /pub reserve: Span<ReserveDrop>,\s*\}/);
  assert.match(T, /buy_tax_mkt_bps: u16,\s*max_wallet_tiers: Span<WalletTier>,\s*\)/);
  assert.match(L, /fn wiring_v8\(self: @TState\) -> \(ContractAddress, ContractAddress, ContractAddress, ContractAddress, ContractAddress\);/);
});

test("flag: dark unless NEXT_PUBLIC_STARKPAD_V8=1 and v8.json names locker + token class", () => {
  assert.equal(CFG.v8Active({ locker: "0x1", tokenClass: "0x2" }, false), null);
  assert.equal(CFG.v8Active({ locker: "", tokenClass: "0x2" }, true), null);
  assert.equal(CFG.v8Active({ locker: "0x0", tokenClass: "0x2" }, true), null);
  assert.deepEqual(CFG.v8Active({ locker: "0x1", tokenClass: "0x2", deployBlock: 5 }, true), { locker: "0x1", tokenClass: "0x2", deployBlock: 5 });
  assert.deepEqual(JSON.parse(read("lib/starknet/v8.json")), { locker: "", tokenClass: "", deployBlock: 0 });
});

test("launch calldata: LaunchParamsV8 (13 felts + Span<ReserveDrop>) + Span<OpeningBuy> (4 felts each), golden", () => {
  const p = { token: "0xa", quote: "0xb", fee: 0x1234n, tickSpacing: 200, initialTick: -1000, split: { holdersBps: 5000, buybackBps: 0, marketingBps: 0, creatorBps: 5000 }, marketingWallet: "0x0", taxBps: 150, platformFeeBps: 20,
    reserve: [{ to: "0xe", amount: 7n * E18 }, { to: "0xe", amount: Q128 + 2n }] };
  const d = A.launchCalldata(p, [{ recipient: "0xc", quoteIn: E18, minOut: 5n }, { recipient: "0xd", quoteIn: 2n, minOut: Q128 + 1n }]);
  assert.deepEqual(d, ["0xa", "0xb", "0x1234", "0xc8", "0x3e8", "0x1", "0x1388", "0x0", "0x0", "0x1388", "0x0", "0x96", "0x14",
    "0x2", "0xe", "0x6124fee993bc0000", "0x0", "0xe", "0x2", "0x1",
    "0x2", "0xc", "0xde0b6b3a7640000", "0x5", "0x0", "0xd", "0x2", "0x1", "0x1"]);
  assert.equal(d.length, A.LAUNCH_PARAMS_FIXED_FELTS + 1 + 2 * A.RESERVE_DROP_FELTS + 1 + 2 * A.OPENING_LEG_FELTS);
  assert.deepEqual(A.openingOfLaunch(d), { quote: "0xb", reserve: [{ to: "0xe", amount: 7n * E18 }, { to: "0xe", amount: Q128 + 2n }], legs: [{ recipient: "0xc", quoteIn: E18, minOut: 5n }, { recipient: "0xd", quoteIn: 2n, minOut: Q128 + 1n }] });
  assert.equal(A.openingOfLaunch(d.slice(0, -1)), null);
  // no airdrop (the default): an empty span
  assert.deepEqual(A.launchCalldata({ ...p, reserve: [] }, []).slice(13), ["0x0", "0x0"]);
  assert.throws(() => A.launchCalldata({ ...p, platformFeeBps: 70000 }, []));
  assert.throws(() => A.launchCalldata(p, [{ recipient: "0xc", quoteIn: Q128, minOut: 1n }]), /u128/);
});

test("token constructor calldata: field order of token_v8 constructor, golden", () => {
  const d = A.tokenCtorCalldata({
    name: "Ab", symbol: "C", supply: 1000n * E18, creator: "0xc0", rewardToken: "0xb", locker: "0x1000", protectSecs: 0, maxWalletBps: 0, maxTxBps: 0,
    earlySecs: 0, earlySigner: "0x0", earlyCapBps: 0, earlyWalletBps: 0, snipeBps: 9000, snipeSecs: 300, whitelist: ["0x7", "0x8"],
    buyTaxBps: 100, buyTaxMaxBps: 500, buyTaxMktBps: 2500, tiers: [{ fromMcap: 0n, maxBps: 200, maxTxBps: 0 }, { fromMcap: 20_000n * E18, maxBps: 150, maxTxBps: 100 }],
  });
  assert.deepEqual(d, [
    "0x0", "0x4162", "0x2", "0x0", "0x43", "0x1", // ByteArray "Ab", "C": (full words, pending word, pending len)
    "0x3635c9adc5dea00000", "0x0", "0xc0", "0xb", "0x1000", // supply u256, creator, reward token, locker
    "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", // protect_secs, max_wallet_bps, max_tx_bps, early_secs, early_signer, early_cap, early_wallet
    "0x2328", "0x12c", "0x2", "0x7", "0x8", // snipe_bps, snipe_secs, whitelist span
    "0x64", "0x1f4", "0x9c4", // buy tax now, ceiling, marketing part
    "0x2", "0x0", "0x0", "0xc8", "0x0", "0x43c33c1937564800000", "0x0", "0x96", "0x64", // tiers span (from_mcap u256, max_bps, max_tx_bps)
  ]);
});

test("view decoders: PlatformConfig 11, LaunchTerms 15, BuybackState 18, buy_tax 6, owed 10; short answers throw", () => {
  const h = (xs) => xs.map((x) => "0x" + BigInt(x).toString(16));
  assert.deepEqual(A.decodeConfig(h([1000, 1000, 5000, 5000, 0, 500, 1000, 2000, 1000, 172800, 172800])), CONFIG);
  assert.throws(() => A.decodeConfig(h([1, 2, 3])), /short/);
  const t = A.decodeTerms(h([1000, 1000, 172800, 172800, 1000, 500, 5000, 5000, 7, 1, 8, 0, 9, 0, 3]));
  assert.equal(t.reserveTokens, 7n + (1n << 128n)); assert.equal(t.openingTokens, 8n); assert.equal(t.openingQuote, 9n); assert.equal(t.openingLegs, 3);
  const b = A.decodeBuyback(h([5, 0, 100, 1, 0, 101, 2, 0, 3, 0, 4, 0, 102, 6, 0, 1, 7, 0]));
  assert.equal(b.pending, 5n); assert.equal(b.lastAt, 100); assert.equal(b.treasury, 6n); assert.equal(b.burn, true); assert.equal(b.totalKept, 7n);
  assert.deepEqual(A.decodeBuyTax(h([100, 500, 2500, 300, 1700000000, 172800])), { nowBps: 100, maxBps: 500, mktBps: 2500, pendingBps: 300, pendingAt: 1700000000, delay: 172800 });
  assert.deepEqual(A.decodeOwed(h([1, 0, 2, 0, 3, 0, 4, 0, 5, 0])), { accrued: 1n, platform: 2n, creator: 3n, marketing: 4n, community: 5n });
  assert.deepEqual(A.decodeDefaultTiers(h([2, 10000, 200, 0, 50000, 150, 100])), [{ mcapUsd: 10000, maxWalletBps: 200, maxTxBps: 0 }, { mcapUsd: 50000, maxWalletBps: 150, maxTxBps: 100 }]);
  assert.deepEqual(A.decodeOpeningBought(h([0xc, 10, 0, 20, 0])), { recipient: "0x" + "c".padStart(64, "0"), quoteIn: 10n, tokens: 20n });
  assert.deepEqual(A.decodeReserveSent(h([0xe, 3, 1])), { to: "0x" + "e".padStart(64, "0"), amount: 3n + Q128 });
  assert.deepEqual(A.decodeWiring(h([1, 2, 3, 4, 5])), { core: "0x" + "1".padStart(64, "0"), positions: "0x" + "2".padStart(64, "0"), router: "0x" + "3".padStart(64, "0"), avnu: "0x" + "4".padStart(64, "0"), vault: "0x" + "5".padStart(64, "0") });
  assert.equal(A.decodeBool(["0x1"]), true); assert.equal(A.decodeBool(["0x0"]), false);
});

test("split_v8 port: wei-exact, parts sum to the collect, STARKPad 10% of creator + marketing (floors)", () => {
  const fee = (BigInt(120) * Q128) / 10_000n; // 1% tier + 0.2% platform
  const s = { holdersBps: 4000, buybackBps: 1000, marketingBps: 2000, creatorBps: 3000 };
  const r = R.splitV8(1_000_003n, 999n, fee, 20, 0, s, 1000);
  assert.equal(r.qPlatform + r.qTax + r.qHolders + r.qBuyback + r.qMarketing + r.qCreator, 1_000_003n);
  assert.equal(r.tPlatform + r.tTax + r.tTreasury + r.tMarketing + r.tCreator, 999n);
  // slice = q * q128(20) / fee = 166_667 (floor); base 833_336; mkt 166_667, cre 250_000; platform += 16_666 + 25_000
  assert.equal(r.qPlatform, 166_667n + 16_666n + 25_000n);
  assert.equal(r.qMarketing, 166_667n - 16_666n); assert.equal(r.qCreator, 250_000n - 25_000n);
  assert.equal(r.qHolders, 333_334n); assert.equal(r.qBuyback, 833_336n - 333_334n - 166_667n - 250_000n);
  // no buyback share: holders take the remainder (dust to holders)
  const nb = R.splitV8(1001n, 0n, fee, 0, 0, { holdersBps: 5000, buybackBps: 0, marketingBps: 0, creatorBps: 5000 }, 1000);
  assert.equal(nb.qBuyback, 0n); assert.equal(nb.qHolders + nb.qCreator + nb.qPlatform, 1001n); assert.equal(nb.qHolders, 501n);
});

test("buy tax and anti-snipe splits: token_v8 rounding", () => {
  assert.deepEqual(R.buyTaxSplit(1001n, 1000, 2500), { platform: 100n, marketing: 225n, creator: 676n });
  assert.deepEqual(R.snipeSplit(1000n, 5000, 5000), { platform: 500n, creator: 250n, community: 250n });
  assert.deepEqual(R.snipeSplit(1001n, 5000, 5000), { platform: 500n, creator: 250n, community: 251n });
  assert.deepEqual(R.snipeSplit(10_000n, CONFIG.snipePlatformBps, CONFIG.snipeCreatorBps), { platform: 5000n, creator: 2500n, community: 2500n });
});

test("fee breakdown: platform = slice + 10% of creator and marketing (+ of the buy fee); holders / buyback never cut", () => {
  const pf = R.poolFee("1", 20);
  assert.equal(pf.bps, 120);
  const f = R.feeBreakdown({ poolFeeBps: pf.bps, platformFeeBps: 20, split: { holdersBps: 4000, buybackBps: 1000, marketingBps: 2000, creatorBps: 3000 }, shareBps: 1000, buyTaxBps: 300, buyTaxMktBps: 5000 });
  assert.equal(f.pool.holders, 40); assert.equal(f.pool.buyback, 10);
  assert.equal(f.pool.platformFromCreator, 5); // 10% of (20 + 30)
  assert.equal(f.pool.marketing, 18); assert.equal(f.pool.creator, 27);
  assert.equal(f.buyTax.platform, 30); assert.equal(f.buyTax.marketing, 135); assert.equal(f.buyTax.creator, 135);
  assert.equal(f.platformSell, 25); assert.equal(f.platformBuy, 55);
  const sum = f.pool.platformSlice + f.pool.platformFromCreator + f.pool.holders + f.pool.buyback + f.pool.marketing + f.pool.creator;
  assert.equal(sum, pf.bps);
});

test("validation mirrors the contracts: caps from the on-chain config, never hard-coded", () => {
  assert.deepEqual(R.checkDraft(draft(), LIMITS, CTX), []);
  assert.ok(keys(R.checkDraft(draft({ buyTaxMaxBps: 501 }), LIMITS, CTX)).includes("Buy fee ceiling: at most {pct}"));
  const low = { ...LIMITS, config: { ...CONFIG, buyTaxCapBps: 300 } };
  assert.ok(keys(R.checkDraft(draft({ buyTaxMaxBps: 301 }), low, CTX)).includes("Buy fee ceiling: at most {pct}"));
  assert.deepEqual(R.checkDraft(draft({ buyTaxMaxBps: 300 }), low, CTX), []);
  // total cost: pool 1.2% + 5% fits 10%; a 7% cap refuses it
  assert.deepEqual(R.checkDraft(draft({ buyTaxMaxBps: 500 }), LIMITS, CTX), []);
  assert.ok(keys(R.checkDraft(draft({ buyTaxMaxBps: 500 }), { ...LIMITS, config: { ...CONFIG, totalCostCapBps: 600 } }, CTX)).includes("Pool fee plus buy fee ceiling: at most {pct} per trade"));
  assert.ok(keys(R.checkDraft(draft({ buyTaxBps: 200, buyTaxMaxBps: 100 }), LIMITS, CTX)).includes("Buy fee now: at most the ceiling"));
  // split rules
  const sp = (s) => keys(R.checkDraft(draft({ split: s, marketingWallet: s.marketingBps ? "0x77" : "" }), LIMITS, CTX));
  assert.ok(sp({ holdersBps: 5000, buybackBps: 0, marketingBps: 0, creatorBps: 4999 }).includes("Split: the four parts must add up to 100%"));
  assert.ok(sp({ holdersBps: 2000, buybackBps: 1000, marketingBps: 0, creatorBps: 7000 }).includes("Split: holder rewards and buyback together at least 30%") === false);
  assert.ok(sp({ holdersBps: 2900, buybackBps: 0, marketingBps: 0, creatorBps: 7100 }).includes("Split: creator and marketing together at most 70%"));
  assert.ok(sp({ holdersBps: 2900, buybackBps: 0, marketingBps: 3000, creatorBps: 4100 }).length > 0);
  assert.ok(keys(R.checkDraft(draft({ split: { holdersBps: 5000, buybackBps: 0, marketingBps: 1000, creatorBps: 4000 } }), LIMITS, CTX)).includes("Marketing wallet: needed for a marketing share"));
  assert.ok(keys(R.checkDraft(draft({ split: { holdersBps: 4000, buybackBps: 1000, marketingBps: 0, creatorBps: 5000 }, tier: "0.3" }), LIMITS, CTX)).includes("Buyback needs a pool fee of at least 1% and a larger buyback share"));
  // pool tax: <= 6%, never with a buy fee; the pool fee must hold platform + tax + 0.3%
  assert.deepEqual(R.checkDraft(draft({ poolTaxBps: 300 }), LIMITS, CTX), []);
  assert.ok(keys(R.checkDraft(draft({ poolTaxBps: 601 }), LIMITS, CTX)).includes("Pool tax: at most {pct}"));
  assert.ok(keys(R.checkDraft(draft({ poolTaxBps: 100, buyTaxBps: 100, buyTaxMaxBps: 100 }), LIMITS, CTX)).includes("Choose one creator fee: a fixed pool tax or a buy fee, not both"));
  assert.equal(R.poolFee("1", 20, 300).bps, 420);
  // anti-snipe: both or none, <= 90% / 300 s; whitelist <= 50, needs the tax, no creator, no dupes
  assert.ok(keys(R.checkDraft(draft({ snipeBps: 9000, snipeSecs: 0 }), LIMITS, CTX)).includes("Anti-snipe tax: up to 90% for up to 5 minutes, both set or both off"));
  assert.ok(keys(R.checkDraft(draft({ snipeBps: 9001, snipeSecs: 300 }), LIMITS, CTX)).length);
  assert.deepEqual(R.checkDraft(draft({ snipeBps: 9000, snipeSecs: 300, whitelist: ["0x11"] }), LIMITS, CTX), []);
  const many = Array.from({ length: 51 }, (_, i) => "0x" + (i + 100).toString(16));
  assert.ok(keys(R.checkDraft(draft({ snipeBps: 5000, snipeSecs: 60, whitelist: many }), LIMITS, CTX)).includes("Up to 50 addresses: remove {n}"));
  assert.ok(keys(R.checkDraft(draft({ whitelist: ["0x11"] }), LIMITS, CTX)).includes("The tax-free list needs the anti-snipe tax"));
  assert.ok(keys(R.checkDraft(draft({ snipeBps: 5000, snipeSecs: 60, whitelist: [CTX.creator] }), LIMITS, CTX)).includes("Your own wallet can't be on the tax-free list"));
  assert.ok(keys(R.checkDraft(draft({ snipeBps: 5000, snipeSecs: 60, whitelist: ["0x11", "0x011"] }), LIMITS, CTX)).includes("Listed more than once: {list}"));
  // bundle legs: no protocol / marketing recipient; caps
  assert.ok(keys(R.checkDraft(draft({ bundle: [{ to: "0x2000", quoteIn: "1" }] }), LIMITS, CTX)).includes("Opening buy {n}: can't go to the marketing wallet or a STARKPad contract"));
  assert.ok(keys(R.checkDraft(draft({ bundle: [{ to: "0x55", quoteIn: "0" }] }), LIMITS, CTX)).includes("Opening buy {n}: enter a STRK amount"));
  assert.deepEqual(R.checkDraft(draft({ bundle: [{ to: "0x55", quoteIn: "12.5" }] }), LIMITS, CTX), []);
});

test("airdrop at launch: paste box mirrors locker _check_launch (<= 50 sends, > 0, no system address, <= cap, start tier)", () => {
  const supply = 1_000_000_000n * E18;
  const lines = R.parseAirdrop("0xa1, 1.5%\n\n0xa2 2500000 tokens\n0xa1, 0.5\nnot an address\n0xa3, 1.1234567", supply);
  assert.deepEqual(lines.map((x) => [x.line, x.amount]), [[1, 15_000_000n * E18], [3, 2_500_000n * E18], [4, 5_000_000n * E18], [5, null], [6, null]]);
  const ad = R.airdropDrops(lines);
  assert.equal(ad.drops.length, 3); assert.equal(ad.total, 22_500_000n * E18);
  assert.equal(ad.per.size, 2); // duplicates add up
  assert.equal([...ad.per.values()][0], 20_000_000n * E18);
  const ak = (text, p = {}) => keys(R.checkDraft(draft({ airdrop: text, ...p }), LIMITS, CTX));
  assert.deepEqual(ak("0xa1, 2%\n0xa2, 1%"), []); // 2% = the start tier exactly
  assert.ok(ak("0xa1, 1.5%\n0xa1, 0.6%").some((k) => k.startsWith("Airdrop: lines {list} are over the max a wallet can hold at launch")));
  assert.deepEqual(ak("0xa1, 3%", { tiersOn: false }), []);
  assert.ok(ak("junk").includes("Airdrop: lines {list} need an address, then a % of supply or a token amount"));
  assert.ok(ak("0xa1, 0").includes("Airdrop: lines {list} send nothing"));
  assert.ok(ak("0x2000, 1%").includes("Airdrop: lines {list} go to a token, pool or STARKPad contract"));
  assert.ok(ak("0x1000, 1%").includes("Airdrop: lines {list} go to a token, pool or STARKPad contract"));
  const wide = Array.from({ length: 11 }, (_, i) => `0x${(i + 0xb0).toString(16)}, 2%`).join("\n");
  assert.ok(ak(wide, { tiersOn: false }).includes("Airdrop: at most {pct} of supply in total")); // 22% > 20%
  assert.ok(keys(R.checkDraft(draft({ airdrop: "0xa1, 15%", tiersOn: false }), { ...LIMITS, config: { ...CONFIG, reserveCapBps: 1000 } }, CTX)).includes("Airdrop: at most {pct} of supply in total"));
  const many = Array.from({ length: 51 }, (_, i) => `0x${(i + 0x100).toString(16)}, 0.01%`).join("\n");
  assert.ok(ak(many).includes("Airdrop: at most {n} lines"));
  assert.equal(R.caps({ ...LIMITS, config: { ...CONFIG, reserveCapBps: 9000 } }).reserveBps, 2000); // hard max 20%
});

test("dashboard: no dead controls (buy fee cap 0, no buyback share, no tiers hide their actions)", () => {
  const v = R.launchViewFromWire({
    token: "0xabc", id: "7", creator: "0xc0", taxReceiver: "0xc0", marketingWallet: "0x0", supply: String(1000n * E18),
    terms: { reserveTokens: "0", openingTokens: "0", openingQuote: "0", openingLegs: 0, launchedAt: 1, windowEnd: 0 },
    split: { holdersBps: 5000, buybackBps: 0, marketingBps: 0, creatorBps: 5000 }, pendingSplit: { holdersBps: 0, buybackBps: 0, marketingBps: 0, creatorBps: 0, effectiveAt: 0 },
    pendingMarketing: { wallet: "0x0", effectiveAt: 0 }, buyback: { burn: true, totalSpent: "0", totalBought: "0", treasury: "0" },
    platformFeeBps: 20, shareBps: 1000, poolFeeBps: 120, poolQuoteFees: "0",
    buyTax: { nowBps: 0, maxBps: 0, mktBps: 0, pendingBps: 0, pendingAt: 0 }, owed: { creator: "0", marketing: "0", community: "0" },
    snipe: { bps: 0, secs: 0, endsAt: 0 }, whitelist: [], marketingOwed: ["0", "0"], maxWallet: null, maxWalletRows: [],
    reserve: { total: "0", sends: [] }, opening: [], chainNow: 100,
  });
  const ids = R.dashActions(v, "0xc0", 100).map((a) => a.id);
  for (const gone of ["lowerTax", "raiseTax", "cancelTax", "buyback", "setBurn", "burnTreasury", "openMaxWallet", "flushSnipe"]) assert.ok(!ids.includes(gone), gone);
  assert.ok(ids.includes("claim"));
});

test("opening buys: total <= opening cap of supply; each wallet and buy within the start tier", () => {
  const supply = 1_000_000_000n * E18;
  const rows = [{ fromMcap: 0n, maxBps: 200, maxTxBps: 0 }, { fromMcap: 20_000n * E18, maxBps: 150, maxTxBps: 0 }];
  assert.deepEqual(R.openingProblems([{ to: "0x1", tokens: 20_000_000n * E18 }], supply, 1000, rows, 0n), []);
  assert.ok(keys(R.openingProblems([{ to: "0x1", tokens: 20_000_001n * E18 }], supply, 1000, rows, 0n)).includes("Opening buy {n}: over the max a wallet can hold at launch"));
  const two = R.openingProblems([{ to: "0x1", tokens: 15_000_000n * E18 }, { to: "0x01", tokens: 6_000_000n * E18 }], supply, 1000, rows, 0n);
  assert.ok(keys(two).includes("Opening buy {n}: over the max a wallet can hold at launch"));
  // the airdrop lands first, so it counts toward the wallet at the check
  assert.deepEqual(R.openingProblems([{ to: "0x1", tokens: 10_000_000n * E18 }], supply, 1000, rows, 0n, new Map([["0x1", 10_000_000n * E18]])), []);
  assert.ok(keys(R.openingProblems([{ to: "0x1", tokens: 10_000_000n * E18 }], supply, 1000, rows, 0n, new Map([["0x1", 10_000_001n * E18]]))).length);
  const legs = Array.from({ length: 6 }, (_, i) => ({ to: "0x" + (i + 1).toString(16), tokens: 18_000_000n * E18 }));
  assert.ok(keys(R.openingProblems(legs, supply, 1000, rows, 0n)).includes("Opening buys together: at most {pct} of supply"));
  assert.deepEqual(R.openingProblems(legs, supply, 1000, [], 0n).length, 1);
});

test("disclosures: lower at once, raise after the delay, the class has no pause / freeze / blocklist / mint / upgrade", () => {
  const d = R.disclosures({ ...draft({ buyTaxBps: 100, buyTaxMaxBps: 300 }) }, CONFIG);
  const can = d.can.map((x) => x.key), cannot = d.cannot.map((x) => x.key);
  assert.ok(can.includes("Lower the buy fee at any time, effective at once."));
  const raise = d.can.find((x) => x.key.startsWith("Raise the buy fee up to"));
  assert.deepEqual(raise.vars, { max: "3%", delay: "2 d" });
  assert.ok(cannot.includes("Pause, freeze, blocklist, mint or upgrade: these functions do not exist."));
  assert.ok(cannot.includes("Tax sells: the sell side is the fixed pool fee."));
  assert.deepEqual(d.placed.map((x) => x.key), ["No airdrop at launch."]);
  // no buy fee: no lower / raise lines, "can't add one"; tiers off: no remove line; airdrop disclosed with its size
  const z = R.disclosures({ ...draft({ tiersOn: false, poolTaxBps: 200 }) }, { ...CONFIG, creatorDelay: 90_000 }, { wallets: 3, bps: 4.5 });
  assert.ok(!z.can.some((x) => x.key.includes("buy fee")));
  assert.ok(!z.can.some((x) => x.key.includes("max a wallet can hold")));
  assert.ok(z.cannot.some((x) => x.key === "Add a buy fee: this launch has none, and that is fixed."));
  assert.deepEqual(z.cannot.find((x) => x.key.startsWith("Change the pool tax")).vars, { pct: "2%" });
  assert.deepEqual(z.placed[0].vars, { pct: R.bpsPct(4.5), n: 3 });
  assert.equal(z.can.find((x) => x.vars?.delay)?.vars.delay, "25 h");
  for (const x of [...d.can, ...d.cannot, ...z.can, ...z.cannot, ...z.placed]) assert.doesNotMatch(x.key, /UniPad|Pad/);
});

test("dashboard actions: ONE multicall each, exact entry points and arguments", () => {
  const T = { locker: "0x1000", id: "7", token: "0xabc", marketingWallet: "0x77" };
  const sh = (cs) => cs.map((c) => [c.contract_address, c.entry_point, c.calldata]);
  assert.deepEqual(sh(C.actionCalls(T, "claim")), [["0x1000", "collect", ["0x7"]], ["0xabc", "claim_tax", []]]);
  assert.deepEqual(sh(C.actionCalls(T, "buyback")), [["0x1000", "collect", ["0x7"]], ["0x1000", "buyback", ["0x7"]]]);
  assert.deepEqual(sh(C.actionCalls(T, "payMarketing")), [["0x1000", "claim_marketing", ["0x7", "0x77"]]]);
  assert.deepEqual(sh(C.actionCalls(T, "setBurn", { burn: false })), [["0x1000", "set_buyback_burn", ["0x7", "0x0"]]]);
  assert.deepEqual(sh(C.actionCalls(T, "lowerTax", { bps: 50 })), [["0xabc", "lower_buy_tax", ["0x32"]]]);
  assert.deepEqual(sh(C.actionCalls(T, "raiseTax", { bps: 300 })), [["0xabc", "schedule_buy_tax", ["0x12c"]]]);
  assert.deepEqual(sh(C.actionCalls(T, "cancelTax")), [["0xabc", "cancel_buy_tax", []]]);
  assert.deepEqual(sh(C.actionCalls(T, "openMaxWallet")), [["0xabc", "open_max_wallet", []]]);
  assert.deepEqual(sh(C.actionCalls(T, "proposeSplit", { split: { holdersBps: 6000, buybackBps: 0, marketingBps: 0, creatorBps: 4000 } })), [["0x1000", "propose_split", ["0x7", "0x1770", "0x0", "0x0", "0xfa0"]]]);
  assert.deepEqual(sh(C.actionCalls(T, "proposeMarketing", { wallet: "0x88" })), [["0x1000", "propose_marketing_wallet", ["0x7", "0x88"]]]);
  assert.ok(!R.ACTION_IDS.includes("pullStaking"));
  assert.equal(C.actionCalls(T, "lowerTax"), null);
  for (const id of R.ACTION_IDS) assert.ok(C.actionCalls(T, id, { bps: 1, wallet: "0x1", burn: true, split: { holdersBps: 10000, buybackBps: 0, marketingBps: 0, creatorBps: 0 } }), id);
  assert.equal(C.sameCalls(C.actionCalls(T, "claim"), C.actionCalls(T, "claim")), null);
  assert.ok(C.sameCalls(C.actionCalls(T, "claim"), C.actionCalls(T, "buyback")));
});

test("launch multicall: deploy, supply to locker, exact approve, launch (airdrop inside), app fee", () => {
  const ctor = { name: "Moon", symbol: "MOON", supply: 1000n * E18, creator: "0xc0", rewardToken: "0xb", locker: "0x1000", protectSecs: 0, maxWalletBps: 0, maxTxBps: 0, earlySecs: 0, earlySigner: "0x0", earlyCapBps: 0, earlyWalletBps: 0, snipeBps: 0, snipeSecs: 0, whitelist: [], buyTaxBps: 0, buyTaxMaxBps: 0, buyTaxMktBps: 0, tiers: [] };
  const params = { token: "0xabc", quote: "0xb", fee: 1n, tickSpacing: 200, initialTick: 0, split: { holdersBps: 5000, buybackBps: 0, marketingBps: 0, creatorBps: 5000 }, marketingWallet: "0x0", taxBps: 0, platformFeeBps: 20, reserve: [{ to: "0xd0", amount: 5n * E18 }] };
  const i = { tokenClass: "0x5", salt: "0x6", token: "0xabc", locker: "0x1000", quote: "0xb", ctor, params, opening: [{ recipient: "0xc0", quoteIn: 300n, minOut: 1n }, { recipient: "0xd0", quoteIn: 400n, minOut: 1n }], appFee: { to: "0x99", amount: 7n } };
  const cs = C.launchCallsV8(i);
  assert.deepEqual(cs.map((c) => c.entry_point), ["deploy_contract", "transfer", "approve", "launch", "transfer"]);
  assert.deepEqual(cs[1].calldata, ["0x1000", "0x3635c9adc5dea00000", "0x0"]);
  assert.deepEqual(cs[2].calldata, ["0x1000", "0x2bc", "0x0"]);
  const w = C.inputsToWire(i);
  assert.equal(typeof w.ctor.supply, "string");
  assert.deepEqual(C.launchCallsV8(C.inputsFromWire(w)), cs);
  // the sign policy: v8 entries exactly; launch legs to own wallets signed, to others on the confirm sheet
  const src = read("lib/starknet/signPolicy.ts");
  const m = src.match(/lockerV8: new Set\(\[([^\]]+)\]\)/);
  assert.deepEqual(m[1].split(",").map((s) => s.trim().replace(/"/g, "")).sort(), [...A.SIGN_ENTRIES.lockerV8].sort());
  assert.doesNotMatch(src, /reserveV8|stakingV8/);
  const pol = (linked) => ({ self: "0xc0", linked, feeRecipients: ["0x99"], contracts: { "0x1000": "lockerV8", [SP.feltKey("0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125")]: "udc" }, tokenClasses: ["0x5"], deployAddress: () => "0xabc" });
  const ok = SP.reviewCalls(cs, pol(["0xd0"]));
  assert.equal(ok.auto, true, JSON.stringify(ok.reviews.filter((r) => !r.ok), (_k, v) => (typeof v === "bigint" ? String(v) : v)));
  const other = SP.reviewCalls(cs, pol([]));
  assert.equal(other.auto, false);
  assert.ok(other.reviews.some((r) => r.why === "Buys tokens for wallets that aren't yours"));
  // an airdrop to a wallet that isn't the signer's goes to the confirm sheet, never signed silently
  const gift = C.launchCallsV8({ ...i, params: { ...params, reserve: [{ to: "0xee", amount: E18 }] } });
  const g = SP.reviewCalls(gift, pol(["0xd0"]));
  assert.equal(g.auto, false);
  assert.ok(g.reviews.some((r) => r.why === "Gives part of the new token to an address that isn't yours"));
});

test("i18n: every problem, disclosure, action reason and sentence the v8 screens translate is a dictionary key", () => {
  const dict = new Set(JSON.parse(read("lib/i18n/dict/keys.json")));
  const r = read("lib/starknet/launcherV8/rules.ts"), c = read("lib/starknet/launcherV8/calls.ts"), u = read("components/starknet/v8/useV8Send.ts"), d = read("components/starknet/v8/DashboardV8.tsx");
  const used = new Set();
  for (const m of r.matchAll(/p\("\w+", "((?:[^"\\]|\\.)+)"/g)) used.add(m[1]);
  for (const m of r.matchAll(/key: "((?:[^"\\]|\\.)+)"/g)) used.add(m[1]);
  const dash = r.slice(r.indexOf("export function dashActions"), r.indexOf("export const splitIsInstant"));
  for (const m of dash.matchAll(/"([A-Z][^"]+\.)"/g)) used.add(m[1]);
  for (const m of (c + u).matchAll(/"([A-Z][^"]+\.)"/g)) used.add(m[1]);
  const lab = d.slice(d.indexOf("const LABEL"), d.indexOf("const NEEDS"));
  for (const m of lab.matchAll(/:\s*"([^"]+)"/g)) used.add(m[1]);
  assert.deepEqual([...used].filter((k) => !dict.has(k)), []);
  for (const f of ["components/starknet/v8/LaunchV8.tsx", "components/starknet/v8/DashboardV8.tsx", "components/starknet/v8/NoticesV8.tsx", "lib/starknet/launcherV8/rules.ts"]) {
    const s = read(f);
    assert.doesNotMatch(s, /UniPad|Pad|BRAND/, f);
    assert.doesNotMatch(s, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, f);
  }
});
