// Site languages (lib/i18n): every dictionary has every key, placeholders survive, RTL languages flip the page but
// never the chart, and every literal the wired screens pass to t() / <T> exists in the dictionaries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { LANGS, pickBrowserLang, fill, langOf } from "../lib/i18n/langs.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const keys = JSON.parse(read("lib/i18n/dict/keys.json"));
const dict = async (c) => (await import(`../lib/i18n/dict/${c}.ts`)).default;

test("14 languages; Arabic and Persian right-to-left; browser language picked, else English", () => {
  assert.equal(LANGS.length, 14);
  for (const c of ["zh", "es", "ar", "fa", "vi"]) assert.ok(LANGS.some((l) => l.code === c), c);
  assert.deepEqual(LANGS.filter((l) => l.dir === "rtl").map((l) => l.code), ["ar", "fa"]);
  assert.equal(pickBrowserLang(["zh-CN", "en"]), "zh");
  assert.equal(pickBrowserLang(["de-DE", "fa-IR"]), "fa");
  assert.equal(pickBrowserLang(["de-DE"]), "en");
  assert.equal(langOf("xx").code, "en");
  assert.equal(fill("Buy {symbol}", { symbol: "STRK" }), "Buy STRK");
  assert.equal(fill("Buy {symbol}"), "Buy {symbol}");
});

test("every dictionary: all keys, non-empty, {placeholders} kept", async () => {
  const files = readdirSync(new URL("../lib/i18n/dict/", import.meta.url)).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual(files, LANGS.filter((l) => l.code !== "en").map((l) => l.code).sort());
  for (const c of files) {
    const d = await dict(c);
    assert.deepEqual(Object.keys(d).sort(), [...keys].sort(), `${c}: key set`);
    for (const k of keys) {
      assert.ok(d[k] && d[k].trim(), `${c}: "${k}" empty`);
      const ph = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
      assert.equal(ph(d[k]), ph(k), `${c}: placeholders of "${k}"`);
    }
  }
});

test("wired screens: each literal passed to t() / <T> / <Tr> / <Tx> is a dictionary key", () => {
  const files = ["components/Nav.tsx", "components/ReferralPill.tsx", "components/starknet/TerminalBoard.tsx", "app/(site)/starknet/page.tsx", "app/(site)/terminal/[address]/page.tsx", "components/starknet/SwapBox.tsx", "components/starknet/orders/SnOrdersCard.tsx", "components/bundle/StarknetDesk.tsx", "components/LanguagePicker.tsx", "components/starknet/TekSoonPanel.tsx", "components/starknet/DiscoverSections.tsx", "components/starknet/FeeSplitPicker.tsx", "components/starknet/VetBadges.tsx", "components/starknet/BridgeError.tsx", "components/starknet/SnipeTax.tsx", "components/starknet/curve/PremiumFree.tsx", "components/starknet/curve/MaxWallet.tsx", "components/starknet/curve/BulkBuy.tsx", "components/starknet/curve/CurveTrade.tsx", "components/starknet/v8/LaunchV8.tsx", "components/starknet/v8/DashboardV8.tsx", "components/starknet/v8/NoticesV8.tsx", "app/(site)/starknet/launch-v8/page.tsx"];
  // JSX text is entity-decoded at runtime (<T>Buyback &amp; burn</T> looks up "Buyback & burn")
  const jsx = (x) => x.replace(/&amp;/g, "&").replace(/&apos;/g, "'").replace(/&quot;/g, '"');
  const used = new Set();
  for (const f of files) {
    const s = read(f);
    for (const m of s.matchAll(/\bt\("([^"]+)"/g)) used.add(m[1]);
    for (const m of s.matchAll(/<(?:T|Tr)>([^<{][^<]*)<\/(?:T|Tr)>/g)) used.add(jsx(m[1]));
    for (const m of s.matchAll(/<Tx [^>]*>\{"([^"]+)"\}<\/Tx>/g)) used.add(m[1]);
  }
  // the label tables the components translate at render (tabs, columns, nav, stats, order kinds)
  for (const k of ["Trending", "New pairs", "Top gainers", "Top volume", "STARKPad launches", "Token", "Price", "Volume", "Liquidity", "Mkt cap", "Txns", "Holders", "Age",
    "Discover", "Launch", "Trade", "Bridge", "Portfolio", "More", "Tools", "Terminal", "Whitepaper", "Terms and risks",
    "Market cap", "Volume 24h", "Txns 24h", "Supply", "Trades", "Market", "Limit · TP/SL", "Limit", "Stop", "TP / SL", "Trailing", "% move", "Recurring", "You pay", "You receive", "Get my link", "Copy my link",
    // the fee split rows and presets (FeeSplitPicker, lib/starknet/feeSplit.ts) and the team-vetted badges (lib/starknet/vetBadges.ts)
    "Holder dividends", "Buyback & burn", "Marketing wallet", "Creator", "Balanced", "Community", "Burn", "Growth", "Custom",
    "Of every trade fee: {parts}", "{pct} to holders", "{pct} buys back and burns", "{pct} to marketing", "{pct} to you",
    "Vetted by STARKPad team", "Reviewed by the STARKPad team: contract, liquidity lock and team checked. Not financial advice.",
    // the anti-snipe tax-free box's problems (lib/starknet/snipeTax.ts snipeListProblem), translated at render
    "Not Starknet addresses: {list}", "The zero address can't be on the list", "Your own wallet can't be on the list (your opening buy is never taxed)", "Up to 50 addresses: remove {n}",
    // curve pad v4's premium-free box problems (lib/starknet/curveV4.ts premiumFreeProblem), translated at render
    "Your own wallet can't be on the list (your opening buys pay no premium)", "Listed more than once: {list}",
    // curve pad v4's max per wallet (lib/starknet/maxWallet.ts): the row problems, the form's price problem, the revert text
    "Max per wallet: each row from 0.5% to 100%", "Max per wallet: the first row starts at 0", "Max per wallet: each market cap must be higher than the row above",
    "No STRK price right now, so the thresholds can't be set. Try again in a moment.", "This buy would take the wallet past the max a wallet can buy from the curve. Buy less, or use Buy the maximum.",
    "This buy is over the token's max per buy. Buy less, or use Buy the maximum.", "Max per buy: from 0.5% up to the row's max per wallet"]) used.add(k);
  const missing = [...used].filter((k) => !keys.includes(k));
  assert.deepEqual(missing, []);
  assert.match(read("components/Nav.tsx"), /<LanguagePicker \/>/);
  assert.match(read("components/PriceChart.tsx"), /<div ref=\{hostRef\} dir="ltr" data-price-chart=""/);
});
