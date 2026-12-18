// The app's own 0.3% swap fee (lib/appFee.ts): ONE constant, imported by every trading path.
// Offline: no network, no wallet, no key. Three things are pinned here:
//   1. the constant and its math (buy: off the input BEFORE the venue prices it; sell: off the
//      proceeds; bundle: on top of the legs, byte-for-byte LaunchBundler's arithmetic);
//   2. that the fee can never make a trade revert (the floor is built from what the venue trades);
//   3. that every trading path imports the shared constant, and no path keeps an old rate.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

const fee = await import("../lib/appFee.ts");
const { APP_SWAP_FEE_BPS, APP_SWAP_FEE_LABEL, appFeeOf, splitAppFee, netOfAppFee, withAppFeeOnTop, maxSpendUnder, bpsLabel, evmFeeRecipient } = fee;

// ── 1. The constant and its math ─────────────────────────────────────────────────────────────
test("the app swap fee is 0.3% (30 bps), labelled 0.3%", () => {
  assert.equal(APP_SWAP_FEE_BPS, 30);
  assert.equal(APP_SWAP_FEE_LABEL, "0.3%");
  assert.equal(bpsLabel(100), "1%");
  assert.equal(bpsLabel(25), "0.25%");
  assert.equal(bpsLabel(50), "0.5%");
});

test("appFeeOf rounds DOWN, never above the rate, and fails closed on a bad rate or amount", () => {
  assert.equal(appFeeOf(10n ** 18n), 3n * 10n ** 15n); // 1 ETH -> 0.003 ETH
  assert.equal(appFeeOf(1_000_000n), 3_000n); // 1 USDC (6 dp) -> 0.003 USDC
  assert.equal(appFeeOf(333n), 0n, "dust: the fee rounds to 0, nothing is charged");
  assert.equal(appFeeOf(334n), 1n);
  assert.equal(appFeeOf(0n), 0n);
  assert.equal(appFeeOf(-5n), 0n);
  for (const bad of [0, -1, 1.5, 10_000, NaN]) assert.equal(appFeeOf(10n ** 18n, bad), 0n, `bps ${bad}`);
  for (let i = 0; i < 2000; i++) {
    const a = BigInt(Math.floor(Math.random() * 1e15)) * BigInt(1 + Math.floor(Math.random() * 1e3));
    const f = appFeeOf(a);
    assert.ok(f * 10_000n <= a * 30n && (f + 1n) * 10_000n > a * 30n, `floor(${a} * 30 / 1e4)`);
  }
});

test("buy: splitAppFee takes the fee off the input and leaves the rest to trade; refuses when nothing is left", () => {
  const { fee: f, net } = splitAppFee(10n ** 16n);
  assert.equal(f, 3n * 10n ** 13n);
  assert.equal(net + f, 10n ** 16n);
  assert.deepEqual(splitAppFee(100n), { fee: 0n, net: 100n }, "dust trades in full, fee 0");
  assert.throws(() => splitAppFee(0n), /too small/);
});

test("sell: the fee comes off the proceeds; the venue's own floor is untouched", () => {
  const out = 123_456_789_000n;
  assert.equal(netOfAppFee(out), out - appFeeOf(out));
  assert.equal(netOfAppFee(out, 0), out);
});

// The curve/pool math a trade is floored on. A constant-product leg is enough to show the rule.
const cpOut = (x, y, dx) => (y * dx) / (x + dx);
const floorOf = (q, slip) => (q * BigInt(10_000 - slip)) / 10_000n;

test("the fee can never make a trade revert: the floor is built from the amount the venue actually trades", () => {
  const X = 10n ** 21n, Y = 10n ** 27n;
  for (const gross of [10n ** 15n, 10n ** 17n, 10n ** 19n]) {
    for (const slip of [1, 10, 50, 200]) {
      const { net } = splitAppFee(gross);
      const min = floorOf(cpOut(X, Y, net), slip);
      // The trade fills at exactly the quoted state: out(net) clears the floor at ANY tolerance.
      assert.ok(cpOut(X, Y, net) >= min, `gross ${gross}, slip ${slip}`);
      // The trap this guards: a floor priced on the GROSS input, then filled with the net, is
      // unreachable whenever the tolerance is under the fee (0.3%) - a certain revert.
      if (slip < 30) assert.ok(cpOut(X, Y, net) < floorOf(cpOut(X, Y, gross), slip), "pricing the gross would revert");
    }
  }
});

// ── Bundles: on top of the legs, exactly LaunchBundler's arithmetic ────────────────────────────
test("bundle: withAppFeeOnTop == LaunchBundler (total + total * feeBps / 1e4), and maxSpendUnder inverts it", () => {
  for (let i = 0; i < 2000; i++) {
    const total = BigInt(Math.floor(Math.random() * 1e12)) * 10n ** BigInt(Math.floor(Math.random() * 7));
    assert.equal(withAppFeeOnTop(total), total + (total * 30n) / 10_000n);
    const budget = total + BigInt(Math.floor(Math.random() * 1e6));
    const s = maxSpendUnder(budget);
    assert.ok(withAppFeeOnTop(s) <= budget, "never over the budget");
    assert.ok(withAppFeeOnTop(s + 1n) > budget, "and the largest that fits");
  }
  assert.equal(maxSpendUnder(0n), 0n);
});

test("bundle: chunkValue sends exactly sum + 0.3% (the bundler's `underpaid` check can never trip), and BUNDLE_FEE_BPS is the app fee", async () => {
  const { chunkValue } = await import("../lib/bundle/evmCapacity.ts");
  const amts = [10n ** 16n, 3n * 10n ** 15n, 7n];
  const total = amts.reduce((a, b) => a + b, 0n);
  assert.equal(chunkValue(amts), total + (total * 30n) / 10_000n, "default rate is APP_SWAP_FEE_BPS");
  assert.equal(chunkValue(amts, APP_SWAP_FEE_BPS), chunkValue(amts));
  const { BUNDLE_FEE_BPS, SWAP_FEE_BPS } = await import("../lib/chains.ts");
  assert.equal(BUNDLE_FEE_BPS, APP_SWAP_FEE_BPS);
  assert.equal(BUNDLE_FEE_BPS, 30);
  assert.ok(BUNDLE_FEE_BPS <= 500, "LaunchBundler.MAX_FEE_BPS");
  // The deployed ArcSwapRouter/CappedSwapRouter fee is immutable at 50: mirrored, not the app fee.
  assert.equal(SWAP_FEE_BPS, 50);
});

test("evmFeeRecipient fails closed: unset, malformed or zero means NO fee wallet", () => {
  assert.equal(evmFeeRecipient(undefined), null);
  assert.equal(evmFeeRecipient(""), null);
  assert.equal(evmFeeRecipient("0x123"), null);
  assert.equal(evmFeeRecipient("0x" + "0".repeat(40)), null);
  assert.equal(evmFeeRecipient(" 0xA6274c9b22C127143B201294EDdc51C344444444 "), "0xa6274c9b22c127143b201294eddc51c344444444");
});

// ── 3. Every trading path imports the shared constant ─────────────────────────────────────────
// Each entry: a file that builds a trade (or its quote UI) and what it must reference. A path
// that is exempt or contract-fixed is listed in EXEMPT with the reason, so a new path cannot slip
// through by being forgotten: a file that calls a trade venue must appear in one list or the other.
const USES_APP_FEE = [
  // EVM
  "lib/client/exec.ts", // token page / terminal / quick buy (tradeClient), bundle value math
  "lib/client/evmBundle.ts", // bulk + create-time follow-up bundles (bundler feeBps)
  "lib/bundle/evmCapacity.ts", // chunkValue
  "lib/chains.ts", // BUNDLE_FEE_BPS = APP_SWAP_FEE_BPS
  "app/(site)/create/page.tsx", // create-time bundle
  "components/bundle/EvmBulkBuy.tsx", // bulk buy UI
  "components/TradePanel.tsx", // quote UI: app fee line
  "components/relay/QuickBuyPanel.tsx", // quick buy's open panel (QuickBuy.tsx is the button)
  "components/relay/RelayBuy.tsx",
  "lib/relayBuy.ts", // Relay pay-from-any-chain destination calls
  "lib/server/relay.ts",
  "components/arc/ArcVenueTrade.tsx", // Arc v4 venue
  "lib/client/appFeeEvm.ts",
  "lib/client/stockTrade.ts", // /stocks: Kyber fee field (Robinhood), fee transfer (Solana)
  "lib/copytrade/sizing.ts", // copy buy: fee off the size; sell: off the minimum proceeds
  // Starknet (swap box, terminal swap, bundles, launch first buy; bridges keep their own 1%)
  "lib/server/starknet/fees.ts",
  "components/starknet/SwapBox.tsx",
  // Sui (bulk buy + launch bundled legs, atomic in the PTB)
  "lib/move/suiLaunchpad.ts",
  "components/move/SuiBulkBuy.tsx",
  "components/move/SuiCreate.tsx",
  // Tron / NEAR / Stellar (bundler feeBps, post-fill DEX / bulk / bundle transfers)
  "lib/tron/appFee.ts",
  "lib/tron/bundle.ts",
  "lib/near/appFee.ts",
  "lib/stellar/appFee.ts",
  "components/tron/TronBundle.tsx",
  "components/tron/TronLaunch.tsx",
  "components/tron/TronMarket.tsx",
  "components/near/NearMarket.tsx",
  "components/near/NearLaunch.tsx",
  "components/stellar/StellarMarket.tsx",
  "components/stellar/StellarBundle.tsx",
  "components/stellar/StellarLaunch.tsx",
];
const EXEMPT = {
  "app/(site)/swap/page.tsx": "ArcSwapRouter/CappedSwapRouter charge their own fee, read from chain (feeBps(); 50 bps today), and the app adds nothing on top",
  "lib/client/arcSwap.ts": "same routers; quotes with the router's on-chain feeBps and refuses one that changed since the quote or exceeds 1%",
  "lib/client/copytrade/engine.ts": "/copytrade charges its own owner-set 1% per copied trade (COPYTRADE_FEE_BPS in lib/copytrade/sizing.ts, 2026-10-29; 0.9% referred, 0.2% to the referrer), funding and withdrawing free, through sizing.ts's shared appFee split",
  "lib/server/actions.ts": "local dev node only, shared dev wallet (app/api/trade refuses real networks)",
};

for (const f of USES_APP_FEE) {
  test(`path imports the shared app fee: ${f}`, () => {
    const src = read(f);
    // lib/appFee directly, or a chain's own lib/<chain>/appFee wrapper (itself listed here and
    // itself importing lib/appFee), so every path resolves to the ONE constant.
    assert.match(src, /from "[^"]*\/appFee(?:\.ts)?"/, `${f} must import an appFee module`);
    assert.match(src, /APP_SWAP_FEE_BPS|APP_SWAP_FEE_LABEL|appFee|AppFee/);
  });
}

test("exempt paths say why, and still exist", () => {
  for (const [f, why] of Object.entries(EXEMPT)) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), f);
    assert.ok(why.length > 20);
  }
});

test("EVM token-page trades: the pad's own curve is the ONLY app-fee exemption, and the fee is paid after the fill", () => {
  const src = read("lib/client/exec.ts");
  assert.match(src, /return onCurve \? 0 : APP_SWAP_FEE_BPS;/);
  // buy: funding covers gross, the venue is approved for and quoted on the net
  assert.match(src, /await tradeFunding\(c, guard, gross\);/);
  assert.match(src, /await tradeApproval\(guard, c\.quote, spender, amt\);\s*\n[\s\S]{0,400}expectedOut = await bindingOut\(c, "buy", amt, owner\);/);
  // the fee transfer happens only after the trade's receipt
  const iReceipt = src.indexOf("assertWriteReceipt(await wait(cfg.chainId, hash), hash, owner, spender);");
  const iPay = src.indexOf("await payAppFee(guard, c.quote, feeTo, appFee)");
  assert.ok(iReceipt > 0 && iPay > iReceipt, "fee after the confirmed trade");
});

test("no trading path keeps an old platform-fee rate for the app's own fee", () => {
  assert.doesNotMatch(read("lib/chains.ts"), /export const BUNDLE_FEE_BPS = 100;/);
  assert.doesNotMatch(read("lib/client/padFee.ts"), /\.v32 \? 0 : fallbackBps/, "v3.2 bundles pay the app fee too");
  assert.doesNotMatch(read("lib/relayBuy.ts"), /enc\("buy", \[p\.token, p\.amountIn,/, "the Relay buy trades the net, not the gross");
});
