// STARKPad responsive pass (2026-12-08): the live swaps strip rules, the #launch arrival fix, one-tap wallet open on a
// phone, and the pins that keep the pass in place.
// Run: node --experimental-strip-types --test scripts/starkpad-responsive.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const S = await import("../lib/starknet/swapStrip.ts");
const F = await import("../lib/client/wallets/connectFlow.ts");
const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");
const ev = (o = {}) => ({ t: "0x1", s: "buy", v: 12, h: "0xaa", at: 100, ...o });

test("live swaps: landed trades only, once per transaction + token + side, newest first, capped", () => {
  let c = S.mergeSwaps([], [ev(), ev({ h: "0xbb", at: 200, s: "sell" })]);
  assert.deepEqual(c.map((x) => x.h), ["0xbb", "0xaa"]);
  const same = S.mergeSwaps(c, [ev()]);
  assert.equal(same, c, "a repeat changes nothing (no re-render, no second chip)");
  assert.equal(S.mergeSwaps(c, []), c); assert.equal(S.mergeSwaps(c, null), c);
  c = S.mergeSwaps(c, [ev({ s: "sell" })]);
  assert.equal(c.length, 3, "the other side of the same transaction is its own trade");
  assert.equal(S.mergeSwaps(c, [{ t: "", s: "buy", v: 1, h: "0x1", at: 1 }, { t: "0x1", s: "sent", v: 1, h: "0x2", at: 1 }, { t: "0x1", s: "buy", v: 1, h: "", at: 1 }, null]), c, "anything that is not a landed buy or sell is ignored");
  const many = S.mergeSwaps([], Array.from({ length: 40 }, (_, i) => ev({ h: `0x${i}`, at: i })));
  assert.equal(many.length, S.SWAP_STRIP_MAX); assert.equal(many[0].at, 39);
  assert.equal(S.mergeSwaps([], [ev({ v: NaN })])[0].v, 0);
  assert.equal(S.swapLabel(ev(), "ABC", (n) => `$${n}`), "Buy $ABC $12");
  assert.equal(S.swapLabel(ev({ s: "sell", v: 0 }), undefined, (n) => `$${n}`), "Sell - -", "unknown reads \"-\"");
  assert.ok(S.SWAP_STRIP_PX >= 44);
});

test("live swaps wiring: the tab's one stream, fixed height, transform/opacity only, still under reduced motion", () => {
  const live = read("lib/client/snLivePrices.ts");
  assert.match(live, /export function useSnTrades\(on: boolean, fn: \(batch: TradeEvent\[\]\) => void\): void/);
  assert.equal((live.match(/new EventSource\(/g) ?? []).length, 1, "no second connection");
  assert.match(live, /if \(!Array\.isArray\(list\) \|\| !visible\(\)\) return; \/\/ a hidden tab queues nothing\n  if \(T\.size\) \{/);
  const ui = read("components/starknet/LiveSwapsStrip.tsx");
  assert.match(ui, /data-live-swaps className=\{clsx\("flex h-\[44px\] min-w-0 items-center/, "holds its place before the first trade");
  assert.match(ui, /motion-safe:animate-\[tp-slide_\.22s_ease-out\]/);
  assert.match(read("app/globals.css"), /@keyframes tp-slide \{ from \{ transform: translateY\(-8px\); opacity: \.35; \} to \{ transform: none; opacity: 1; \} \}/, "the entry animates transform and opacity only");
  assert.doesNotMatch(ui, /setInterval|setTimeout/, "no timer");
  assert.equal((ui.match(/fetch\(/g) ?? []).length, 1, "one request: the first paint");
  assert.match(ui, /fetch\(withBase\("\/api\/starknet\/recent-swaps"\), \{ cache: "no-store", signal: ac\.signal \}\)/);
  assert.match(ui, /setChips\(\(prev\) => seedSwaps\(prev, j\.swaps\)\)/);
  assert.match(read("components/starknet/MarketGrid.tsx"), /\{view === "grid" && !q\.trim\(\) && <LiveSwapsStrip symbolOf=\{symbolOf\} \/>\}/);
  for (const s of [ui, read("lib/starknet/swapStrip.ts")]) { assert.doesNotMatch(s, /\p{Extended_Pictographic}/u); assert.doesNotMatch(s, /Pad|Launchy/i); }
});

test("#launch arrival: a hash the router writes after mount is still read; no intro banner to fold; reduced motion scrolls at once", () => {
  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /const late = \[60, 400, 1200\]\.map\(\(ms\) => setTimeout\(\(\) => \{ if \(window\.location\.hash\.slice\(1\) !== seen\) read\(\); \}, ms\)\);/);
  assert.match(pg, /late\.forEach\(clearTimeout\);/);
  assert.match(pg, /seen = raw;/);
  // owner 2026-12-09 ("this is not needed"): the intro banner is gone on every screen, so the form is near the top anyway
  assert.doesNotMatch(pg, /launchArrival|Bridge anything|<header\b|<StarknetConnect|<Stat k=/);
  assert.match(pg, /<h1 className="sr-only">STARKPad: launch, trade and bridge on Starknet<\/h1>/, "one heading stays for readers and crawlers");
  assert.ok(pg.indexOf('<h1 className="sr-only">') < pg.indexOf("<TerminalSearch"), "the page opens on search and the tabs");
  assert.match(pg, /behavior: window\.matchMedia\?\.\("\(prefers-reduced-motion: reduce\)"\)\.matches \? "auto" : "smooth"/);
  assert.match(pg, /aria-selected=\{tab === t\.key\}/, "the highlighted tab is the open one");
});

test("phone wallet open: published links only; Starknet gets OKX in one tap and Ready via its documented app scheme", () => {
  assert.deepEqual(F.handoffsFor("starknet").map((h) => h.name), ["OKX Wallet"]);
  assert.deepEqual(F.appOpensFor("starknet"), [{ name: "Ready", nets: ["starknet"], scheme: "ready://" }]);
  assert.deepEqual(F.appOpensFor("evm"), []);
  assert.ok(!F.APP_OPEN.some((a) => /braavos/i.test(a.name)), "Braavos publishes no scheme: no guessed link");
  const ws = read("components/wallet/WalletSheet.tsx");
  assert.match(ws, /\{handoffs\.map\(\(w\) => \(\s*<a key=\{w\.name\} href=\{w\.link\(window\.location\.href\)\} data-handoff=\{w\.name\}/, "every network, Starknet included, lists its one-tap wallets");
  assert.match(ws, /\{appOpensFor\(target\)\.map\(\(w\) => <AppOpenRow key=\{w\.name\} name=\{w\.name\} scheme=\{w\.scheme\} \/>\)\}/);
  assert.match(ws, /const copy = navigator\.clipboard\?\.writeText\(window\.location\.href\);/, "the link is copied before the app opens");
  assert.match(ws, /paste this page&apos;s link/, "the manual path stays for Braavos");
  assert.match(ws, /<CopyLinkRow \/>/);
});

test("touch targets: the market toolbar, dropdowns, list rows and wallet rows reach 44 px on touch screens", () => {
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.doesNotMatch(grid, /\[@media\(pointer:coarse\)\]:min-h-\[40px\]/);
  // presets, the view buttons (one shared class for the three), sections, pair chips, Show more, Buy
  assert.ok(((grid + read("components/starknet/FeaturedCard.tsx")).match(/\[@media\(pointer:coarse\)\]:min-h-\[44px\]/g) ?? []).length >= 6, "Buy is on the featured card (its own file since 2026-12-10)");
  assert.equal((grid.match(/className=\{clsx\(VIEW_BTN, /g) ?? []).length, 3);
  assert.match(read("components/SpSelect.tsx"), /\[@media\(pointer:coarse\)\]:min-h-\[44px\]/);
  assert.match(read("components/wallet/WalletSheet.tsx"), /className="flex min-h-\[44px\] w-full items-center gap-2 rounded-xl px-2 py-2 text-left/);
});

test("keyboard: while an amount is typed in the trade box the fixed Buy / Sell bar steps aside; the field keeps scroll room", () => {
  const css = read("app/globals.css");
  assert.match(css, /body:has\(#trade :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="range"\]\), textarea\):focus\) #sp-buybar \{ display: none; \}/);
  assert.match(css, /#trade :is\(input, textarea\) \{ scroll-margin-block: 96px 132px; \}/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /<div id="trade" className="glass scroll-mt-24/);
  assert.match(css, /html\[data-snpad\] body:has\(#sp-buybar\) \{ padding-bottom: calc\(76px \+ env\(safe-area-inset-bottom\)\); \}/, "the safe-area inset stays");
});
