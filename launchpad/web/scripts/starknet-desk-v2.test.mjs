// The Starknet bundle desk (components/bundle/StarknetDesk.tsx, owner 2026-12-06): fund with any token at the TOP,
// then Trade with a slider per wallet, then the wallet table; everything acts on the checked wallets; a row shows
// landed only from its leg; funding counts only after a balance read-back. Fork proof: npm run fork:starknet-fund.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ui = read("components/bundle/StarknetDesk.tsx");
const ad = read("lib/client/bundle/starknetAdapter.ts");

test("layout top to bottom: summary, Fund, Trade, wallets", () => {
  const at = (m) => ui.indexOf(m);
  // (UX pass 2026-12-12) the sections are rendered in the user's order (lib/starknet/deskLayout.ts), by default Fund,
  // Trade, wallets; the summary always sits above them
  assert.ok(at("<TradeCard ") > at("<FundCard ") && at("<WalletTable ") > at("<TradeCard "));
  assert.ok(at("data-desk-summary") > at("<DeskGrid ") && at("<DeskGrid ") > at("<FundCard "), "sections drawn by the grid; the summary is its left column's head");
  assert.match(read("lib/starknet/deskLayout.ts"), /export const LEFT_SECTIONS = \["fund", "trade", "wallets", "claims", "tools"\] as const;/);
  assert.match(read("app/(site)/starknet/bundle/page.tsx"), /<StarknetDesk initialToken=\{token\} \/>/);
  assert.match(read("app/(site)/bundle/page.tsx"), /chain === "starknet"\) return <div className="space-y-3">\{arcElysium\}<StarknetDesk /);
});

test("Fund: STRK/ETH/USDC/the bundle token/any address, my wallet or a desk wallet, four modes, fee first, one button", () => {
  assert.match(ui, /\["each", "Same each"\], \["total", "Split a total"\], \["random", "Random range"\], \["pct", "% of my balance"\]/);
  assert.match(ui, /<option value="owner">My wallet/);
  assert.match(ui, /Desk wallet #\{i \+ 1\}/);
  assert.match(ui, /Fee 0\.5% = /);
  assert.match(ui, /network ≈ \{net\?\.fee != null/);
  assert.match(ui, /to each of \$\{targets\.length\} selected/);
  assert.match(ui, /reason \|\| `Fund \$\{targets\.length\} wallet/);
  assert.match(ui, /const targets = picked\.filter\(\(w\) => !srcWallet \|\| w\.address !== srcWallet\.address\);/, "the selection only; a source wallet never funds itself");
  assert.match(ui, /isStrk \? \(srcBal > RESERVE \? srcBal - RESERVE : 0n\) : srcBal/, "Max keeps 0.5 STRK for gas");
});

test("Trade: Buy/Sell, master slider, per-row override, only checked rows at their own values", () => {
  // pass 2: % mode keeps the master + per-row sliders; the fixed modes come from lib/starknet/bundleAmounts.ts legAmounts
  assert.match(ui, /p\.picked\.map\(\(w\) => \(\{ wallet: w, amount: rowAmount\(st\.side, p\.rowPct\.get\(w\.address\) \?\? st\.master, p\.balOf\(w\.address\), keep\) \}\)\)/);
  assert.match(ui, /const legsIn = base\.filter\(\(l\) => l\.amount > 0n && !p\.pending\.has\(legKey\(l\.wallet\.address\)\)\)/);
  assert.match(ui, /if \(side === "sell"\) return pct >= 100 \? b\.tokens/);
  assert.match(ui, /const room = b\.quote > keep \? b\.quote - keep : 0n;/);
  assert.match(ui, /aria-label=\{`Percent for wallet/);
});

test("statuses only from legs (landed + tx link), failures listed with their reason, settings per browser, no key stored", () => {
  assert.match(ui, /l\.phase === "done" \? "landed" : l\.phase/);
  assert.match(ui, /lastRun\.legs\.filter\(\(l\) => l\.phase === "failed"\)\.map\(\(l\) => <li key=\{l\.address\}>\{short\(l\.address\)\} · \{l\.note \?\? "failed"\}/);
  assert.match(ui, /const SETTINGS_KEY = "unipad\.sn-desk-settings\.v1";/);
  const stored = [...ui.matchAll(/localStorage\.setItem\((\w+), (\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
  // + imported keys, only as the AES-GCM blob sealed with the desk seed (starknet-desk-import.test.mjs)
  // + round 3: the desk's book (addresses, hashes, amounts only: starknet-bundle-v3.test.mjs "storage")
  // + pass 2: presets (settings only: lib/starknet/bundleAmounts.ts cleanPreset, scripts/starknet-bundle-flex.test.mjs)
  // (2026-12-12) + the token picker's recent tokens (public contracts and tickers only)
  assert.deepEqual(stored, ["SETTINGS_KEY JSON", "DESK_RECENT_KEY JSON", "skey serializeSet", "impKey JSON", "bkey serializeBook", "PRESET_KEY serializePresets"], "only settings, recent tokens, presets, wallet ids, the book and the sealed import blob are stored");
  assert.match(ui, /const blob = await sealImported\(l, await seedNow\(\)\);\n    try \{ localStorage\.setItem\(impKey, JSON\.stringify\(blob\)\)/);
  assert.ok(!/console\.(log|info|debug)/.test(ui));
});

test("adapter: any-asset fund with the fee in the same token, a balance check before, read-back after", () => {
  assert.match(ad, /export async function fundAsset\(/);
  assert.match(ad, /\.\.\.feeCalls\(fee, referrer, asset\)/);
  assert.match(ad, /if \(have < need \+ feeAt\(need, BUNDLE_FUND_FEE_BPS\) \+ reserve\)/);
  assert.match(ad, /const got = await readBackAsset\(asset, chunk\.map/);
  assert.match(ad, /simulation_flags: \["SKIP_VALIDATE"\]/);
});

test("each wallet row: always-on slider + its own Buy / Sell, one wallet at once, fee in the tooltip, landed-only status", () => {
  const d = read("components/bundle/StarknetDesk.tsx");
  assert.match(d, /data-row-slider/);
  assert.doesNotMatch(d, /disabled=\{!sel\.has\(w\.address\)\}/); // the row slider isn't hidden behind the checkbox
  assert.match(d, /data-row-trade/);
  assert.match(d, /legs: \[\{ wallet: w, amount, all \}\]/); // just this wallet (`all`: its exact balance at 100%, round 3)
  assert.match(d, /onClick=\{\(\) => void tradeRow\(w, "buy", buyAmt\)\}/);
  assert.match(d, /onClick=\{\(\) => void tradeRow\(w, "sell", sellAmt\)\}/);
  assert.match(d, /title=\{buyAmt > 0n \? rowTip\("buy", buyAmt\)/);
  assert.match(d, /l\.phase === "done" \? "landed"/);
  assert.match(d, /Bulk|Go with|with \$\{legsIn\.length\} wallet/); // master slider + bulk trade stay
});
