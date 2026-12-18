// The one "Fees N%" line every trade and buy panel shows (lib/tradeFees.ts + components/TradeSummary.tsx).
// Offline: pure math and source checks. Pinned here:
//   1. the total is the SUM of every part (creator tax + app fee + on-chain fee), taken from the
//      live app fee rate, never a typed number;
//   2. one unread part makes the whole line "Unread" (a total that drops a part understates);
//   3. every trade and buy panel renders the shared summary, so they all look the same.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

const { sumFees, feeLineText, partLabel, slippageLabel } = await import("../lib/tradeFees.ts");
const { APP_SWAP_FEE_BPS, setAppFeeBps, getAppFeeBps } = await import("../lib/appFee.ts");

test("the Fees line sums creator tax + app fee + on-chain fee", () => {
  const parts = [
    { label: "Creator tax", bps: 400 },
    { label: "App fee", bps: APP_SWAP_FEE_BPS },
    { label: "Platform fee", bps: 100 },
  ];
  const t = sumFees(parts);
  assert.equal(t.bps, 400 + APP_SWAP_FEE_BPS + 100);
  assert.equal(t.unread, false);
  assert.equal(APP_SWAP_FEE_BPS, 30, "default app fee");
  assert.equal(t.label, "5.3%");
  assert.equal(feeLineText(parts), "5.3%");
  // The owner's example: 4% creator tax + the 0.3% app fee, no on-chain platform fee.
  assert.equal(feeLineText([{ label: "Creator tax", bps: 400 }, { label: "App fee", bps: APP_SWAP_FEE_BPS }, { label: "Platform fee", bps: 0 }]), "4.3%");
  // A pool fee where known is part of the same sum.
  assert.equal(sumFees([...parts, { label: "Pool fee", bps: 25 }]).label, "5.55%");
});

test("the app fee part follows the LIVE rate, not a typed 0.3", () => {
  const before = getAppFeeBps();
  try {
    setAppFeeBps(50);
    assert.equal(feeLineText([{ label: "Creator tax", bps: 400 }, { label: "App fee", bps: getAppFeeBps() }]), "4.5%");
    setAppFeeBps(0);
    assert.equal(feeLineText([{ label: "Creator tax", bps: 400 }, { label: "App fee", bps: getAppFeeBps() }]), "4%");
  } finally {
    setAppFeeBps(before);
  }
  for (const f of ["lib/tradeFees.ts", "components/TradeSummary.tsx"]) {
    const code = read(f).replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /0\.3%|\b30\b/, `${f} must not hardcode the app fee`);
  }
});

test("one unread part makes the line Unread, and the part itself reads Unread", () => {
  const parts = [{ label: "Creator tax", bps: null }, { label: "App fee", bps: 30 }, { label: "Platform fee", bps: 100 }];
  const t = sumFees(parts);
  assert.equal(t.unread, true);
  assert.equal(t.label, "Unread");
  assert.equal(feeLineText(parts), "Unread");
  assert.equal(partLabel(parts[0]), "Unread");
  assert.equal(partLabel(parts[1]), "0.3%");
  // Not-a-number rates are unread too, never a silent 0.
  assert.equal(sumFees([{ label: "x", bps: Number.NaN }]).label, "Unread");
  assert.equal(sumFees([{ label: "x", bps: -1 }]).label, "Unread");
  assert.equal(sumFees([{ label: "x", bps: undefined }]).label, "Unread");
});

test("fixed USD costs are appended, never folded into the percentage; an unread one is Unread", () => {
  const parts = [{ label: "Creator tax", bps: 400 }, { label: "App fee", bps: 30 }];
  assert.equal(feeLineText(parts, [{ label: "Relay fee", text: "$0.12" }]), "4.3% + $0.12");
  assert.equal(sumFees(parts, [{ label: "Relay fee", text: "$0.12" }]).bps, 430);
  assert.equal(feeLineText(parts, [{ label: "Relay fee", text: null }]), "Unread");
});

test("slippage label", () => {
  assert.equal(slippageLabel(200), "2%");
  assert.equal(slippageLabel(50), "0.5%");
  assert.equal(slippageLabel(125), "1.25%");
});

test("the shared summary: You get and Min received always on screen, one Fees line with a breakdown, a gear", () => {
  const src = read("components/TradeSummary.tsx");
  assert.match(src, /You get/);
  assert.match(src, /Fees <span/);
  assert.match(src, /feeLineText\(fees, extras\)/, "the line is the computed sum");
  assert.match(src, /aria-label="Fee breakdown"/);
  assert.match(src, /onMouseEnter=\{\(\) => setHover\(true\)\}/, "opens on hover");
  assert.match(src, /onClick=\{\(\) => setPinned\(\(v\) => !v\)\}/, "and on tap");
  // owner 2026-10-30: the amount and the minimum after slippage are on screen, not behind the (i)
  assert.equal((src.match(/Min received/g) ?? []).length, 1, "Min received appears once, in the visible lines");
  assert.ok(src.indexOf("Min received") > src.indexOf("export function TradeSummary"));
  assert.doesNotMatch(src, /if \(!active\)/, "the box is never hidden");
  assert.match(src, /data-min-received/);
  assert.match(src, /export function SlippageGear/);
  assert.doesNotMatch(src, /[–—]/, "no en or em dashes in UI copy");
});

const PANELS = [
  "components/relay/RelayBuy.tsx",
  "components/relay/QuickBuyPanel.tsx",
  "components/TradePanel.tsx",
  "components/arc/ArcVenueTrade.tsx",
  "components/starknet/SwapBox.tsx",
  "components/bundle/EvmBulkBuy.tsx",
  "components/starknet/curve/BulkBuy.tsx",
  "app/(site)/swap/page.tsx",
  "components/move/SuiTrade.tsx",
  "components/move/AptosTrade.tsx",
  "components/move/SuiBulkBuy.tsx",
  "components/move/AptosBulkBuy.tsx",
  "components/near/NearMarket.tsx",
  "components/stellar/StellarMarket.tsx",
  "components/tron/TronMarket.tsx",
  "components/tron/TronBundle.tsx",
  "components/starknet/curve/CurveTrade.tsx",
];

for (const f of PANELS) {
  test(`panel renders the shared TradeSummary: ${f}`, () => {
    const src = read(f);
    assert.match(src, /from "(?:@\/components|\.{1,2})\/TradeSummary"/, `${f} imports TradeSummary`);
    assert.match(src, /<TradeSummary\b/, `${f} renders it`);
  });
}

test("the route explanations the owner asked to remove are gone", () => {
  const relay = read("components/relay/RelayBuy.tsx");
  assert.doesNotMatch(relay, /Relay&apos;s solver runs the buy/);
  assert.doesNotMatch(relay, /One deposit signed on/);
  assert.match(relay, /Pay with \$\{origin\.symbol\} on \$\{origin\.chain\}/);
  assert.match(relay, /via="Relay"/);
  const panel = read("components/TradePanel.tsx");
  assert.doesNotMatch(panel, /On-chain fees in the quote/);
  assert.doesNotMatch(panel, /Slippage \{slipLabel\}/);
  // The direct-sell fallback stays, shortened, and still says it skips the creator tax.
  assert.match(panel, /Sell directly in the pool\n/);
  assert.match(panel, /No creator tax on this route/);
  assert.match(read("components/relay/QuickBuyPanel.tsx").replace(/\/\/.*$/gm, ""), /^(?![\s\S]*on-chain fees are in the price)/);
});

test("You get is never blank: amount, quoting, no quote, or a prompt", async () => {
  const { receiveText } = await import("../lib/tradeFees.ts");
  assert.deepEqual(receiveText({ receive: "1,234 PEPE" }), { kind: "amount", text: "≈ 1,234 PEPE" });
  assert.equal(receiveText({ receive: null, loading: true }).kind, "loading");
  assert.deepEqual(receiveText({ receive: null, error: "Pool has no liquidity" }), { kind: "error", text: "No quote" });
  assert.deepEqual(receiveText({ receive: null }), { kind: "empty", text: "Enter an amount" });
  // a quote wins over a stale error or a refresh in flight
  assert.equal(receiveText({ receive: "5 USDC", loading: true, error: "x" }).kind, "amount");
});
