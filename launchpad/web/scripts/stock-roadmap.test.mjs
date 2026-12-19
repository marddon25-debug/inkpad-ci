// Owner 2026-12-16: a small "what's coming" strip on the stocks page, and the keeper-restart line as a calm wait.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("the mini roadmap sits at the very top: titles only, no descriptions, no route, provider or bridge names", () => {
  const r = src("components/starknet/stocks/StocksRoadmap.tsx"), p = src("components/starknet/stocks/StocksB.tsx");
  assert.match(p, /<div className="space-y-3" data-testid="sn-stocks-b">\n      \{\/\* owner 2026-12-16: "show roadmap on the upper side": the very top of the page \*\/\}\n      <StocksRoadmap \/>/);
  assert.equal(p.indexOf("<StocksRoadmap />") < p.indexOf("<header"), true, "above the header");
  assert.equal(p.split("<StocksRoadmap />").length, 2, "shown once");
  assert.match(r, /export const ROADMAP: readonly string\[\] = \["Instant trades", "Meme stocks", "STARKStock Rewards", "Stocks as launch collateral"\];/);
  assert.doesNotMatch(r, /note|title=|Pay with/, "no description text; paying with coins is live, not coming");
  const shown = r.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(shown, /robinhood|hyperlane|bridge|kyber|alchemy|layerswap/i);
});

test("design pass: no bridge name in the terms; positions under the chart from a laptop up; the chart never stretches", () => {
  const p = src("components/starknet/stocks/StocksB.tsx"), c = src("components/starknet/stocks/StockChart.tsx");
  // shown text only (code comments may name the route)
  assert.doesNotMatch(p.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n").replace(/\{\/\*[\s\S]*?\*\/\}/g, ""), /Hyperlane|Robinhood|Layerswap/);
  assert.match(p, /<div className="hidden lg:block"><Positions stocks=\{stocks\} markets=\{markets\} onPick=\{setPicked\} \/><\/div>/);
  assert.match(p, /<div className="lg:hidden"><Positions stocks=\{stocks\} markets=\{markets\} onPick=\{setPicked\} \/><\/div>/);
  assert.match(c, /lg:max-h-\[440px\]/);
  assert.doesNotMatch(c, /flex min-w-0 flex-1 flex-col overflow-hidden rounded-3xl/);
});

test("'Stock trading on Starknet is paused right now.' is a calm updating wait in the trade box, never an error", () => {
  const t = src("components/starknet/stocks/TradeBox.tsx");
  assert.match(t, /export const KEEPER_WAIT = \/stock trading on starknet is paused right now\/i;/);
  assert.match(t, /if \(KEEPER_WAIT\.test\(why\)\) \{ setQuote\(\(was\) => \(\{ wait: was\?\.wait \?\? Date\.now\(\), upd: true \}\)\); return; \}/);
  assert.match(t, /KEEPER_WAIT\.test\(e\.message\)\) \{ setQuote/);
  assert.match(t, /quote\.upd \? updatingWaitText\(quote\.wait\) : bridgeWaitText\(quote\.wait\)/);
  // the server's rule is untouched
  assert.match(src("lib/server/starknet/stockRouteBGuard.ts"), /export const KEEPER_AWAY_TEXT = "Stock trading on Starknet is paused right now\.";/);
});

test("owner preview: a browser allowed before shows the stocks skeleton (not home) while the wallet and check load; the tab still needs the server's yes", () => {
  const op = src("components/starknet/stocks/OwnerPreview.tsx");
  assert.match(op, /usePoll<StocksAccess>\(address \? stocksAccessUrl\(address\) : null, \{ every: 60_000, persist: true, persistTtl: ACCESS_KEEP_MS \}\)/);
  assert.match(op, /if \(!ok\) return seen && !no && !late && !access\.error \? <PreviewSkeleton \/> : <>\{children\}<\/>;/);
  assert.match(op, /else if \(no\) localStorage\.removeItem\(PREVIEW_SEEN_KEY\)/);
  assert.match(op, /const ok = previewAllowed\(address, access\.data\);/);
  assert.doesNotMatch(op.slice(op.indexOf("function PreviewSkeleton")), /StocksBTab closed=\{closed\} \/>[\s\S]*PreviewSkeleton/);
});

test("owner 2026-12-19: the strip reads \"What's coming next\", is large and wraps instead of scrolling", () => {
  const r = src("components/starknet/stocks/StocksRoadmap.tsx");
  assert.match(r, /What&apos;s coming next/);
  assert.doesNotMatch(r.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n"), />Coming soon</);
  assert.match(r, /sm:text-\[18px\]/, "a real heading");
  assert.match(r, /flex min-w-0 flex-wrap/);
  assert.doesNotMatch(r, /overflow-x-auto/);
});
