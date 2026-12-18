// 300-WALLET BUNDLES (owner 2026-10-29: "up to 200 wallets, even 300 .. it won't lag .. sell or buy with selected wallets").
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./alias-hook.mjs", import.meta.url));
const D = await import("../lib/bundleDesk.ts");
const B = await import("../lib/arcWalletBundle.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("the cap is 300 wallets; the fee is a flat 3% at any size", () => {
  assert.equal(B.BUNDLE_MAX_WALLETS, 300);
  assert.equal(B.bundleFeeBps(300), 300);
  assert.equal(B.bundleFeeBps(200), 300);
});

test("windowRows: small lists mount everything; 300 rows mount only the view + overscan, heights add up", () => {
  assert.deepEqual(D.windowRows(40, 900, 560, 78), { from: 0, to: 40, top: 0, bottom: 0 });
  for (const top of [0, 78 * 100, 78 * 290, 999_999]) {
    const w = D.windowRows(300, top, 560, 78);
    assert.ok(w.to - w.from <= Math.ceil(560 / 78) + 17, `mounted ${w.to - w.from}`);
    assert.equal(w.top + (w.to - w.from) * 78 + w.bottom, 300 * 78, "spacers + rows = the full height");
    assert.ok(w.from >= 0 && w.to <= 300 && w.from <= w.to);
  }
});

test("row ranges and shift-click spans", () => {
  assert.deepEqual(D.parseRowRange("1-50", 300), [0, 50]);
  assert.deepEqual(D.parseRowRange(" 20 – 10 ", 300), [9, 20]);
  assert.deepEqual(D.parseRowRange("250:400", 300), [249, 300]);
  assert.equal(D.parseRowRange("abc", 300), null);
  assert.equal(D.parseRowRange("400-500", 300), null);
  const order = ["a", "b", "c", "d", "e"];
  assert.deepEqual(D.shiftSpan(order, "b", "d"), ["b", "c", "d"]);
  assert.deepEqual(D.shiftSpan(order, "e", "c"), ["c", "d", "e"]);
  assert.deepEqual(D.shiftSpan(order, null, "c"), ["c"]);
  assert.deepEqual(D.shiftSpan(order, "zz", "c"), ["c"]);
});

test("execution at 300: fan-out batches via Multicall3 (≤150 a tx, measured 5.5M gas), nonces only for senders, sends throttled", () => {
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /export const FANOUT_PER_TX = 150;/);
  assert.match(eng, /functionName: "aggregate3Value"/);
  assert.match(eng, /gas !== null && gas < 16_000_000n/, "a batch is only sent as one tx under the 2^24 cap");
  assert.match(eng, /const prefetchBalances = /);
  assert.match(eng, /await ensure\(\[\.\.\.gifts\.map\(\(g\) => g\.k\), \.\.\.subs\.filter/);
  assert.equal((eng.match(/prefetchBalances\(legs\)/g) ?? []).length, 2, "both one-tx paths read balances only");
  assert.match(eng, /const SEND_SLOTS = 24;/);
  assert.match(eng, /if \(addresses\.length > WARM_MAX\) return;/);
  assert.match(eng, /export const READ_BATCH_BYTES = 4_096;/);
});

test("the table at 300: memoized rows with stable callbacks, windowed desktop rows, content-visibility cards, incremental refresh, async keys", () => {
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /const WalletRow = memo\(function WalletRow/);
  assert.match(dash, /const WalletCard = memo\(function WalletCard/);
  assert.equal((dash.match(/\}, rowEq\);/g) ?? []).length, 2);
  assert.match(dash, /fnCache = useRef\(new Map/);
  // rows are shorter without the per-wallet trade controls (simple view, 2026-11-08)
  assert.match(dash, /windowRows\(visible\.length, scrollTop, 560, ROW_H, 8, WINDOW_FROM\)/);
  assert.match(dash, /contentVisibility: "auto"/);
  assert.match(dash, /if \(p\.usdc === r\.usdc && p\.tokens === r\.tokens && !p\.unread\) return p;/, "an unchanged wallet keeps its object");
  assert.match(dash, /return changed \? next : cur;/, "a refresh that changed nothing doesn't re-render");
  assert.match(dash, /const nScan = scanCount\(setRef\.current, BUNDLE_MAX_WALLETS\);/);
  assert.match(dash, /deriveRecoverySetAsync\(s, token, nScan\)/);
  assert.match(dash, /buildIds\(setRef\.current, amounts\.length, BUNDLE_MAX_WALLETS\)/);
  assert.ok(!/fundAndBuy\(\{/.test(dash), "no more one popup per wallet over 100");
  assert.match(src("lib/client/bundleDerive.ts"), /export const LEGACY_BUNDLE_MAX = 100;/);
  assert.match(src("components/bundle/ArcWalletBundle.tsx"), /deriveRecoverySetAsync\(s, tkn, BUNDLE_MAX_WALLETS\)/);
});

test("selected wallets drive every action: desk, auto orders, fund, sweep", () => {
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(src("components/bundle/BundleTradeDesk.tsx"), />Selected · \{p\.selected\.size\}</);
  assert.match(src("components/bundle/BundleAutoOrders.tsx"), /`Selected · \$\{p\.selected\.size\}`/);
  assert.match(dash, /positions\.filter\(\(p\) => \(selected\.size \? selected\.has\(p\.address\.toLowerCase\(\)\) : true\) && \(p\.tokens > 0n \|\| p\.usdc > 0n\)\)/, "sweep");
  assert.match(dash, /const fundTargets = useMemo\(\(\) => positions\.filter\(\(p\) => \(selected\.size \? selected\.has\(p\.address\.toLowerCase\(\)\) : true\)\)/, "fund (same and cross chain) acts on the selection");
  assert.match(dash, /\["All", \(\) => true\], \["None", \(\) => false\], \["Holding"/);
  assert.match(dash, /parseRowRange\(rangeText, visible\.length\)/);
});
