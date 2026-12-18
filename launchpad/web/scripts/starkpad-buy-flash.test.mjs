// Owner 2026-12-09: "if there are buys, it needs to be flashy on their cards on discover page". A landed buy holds its
// card's glow ~1.6 s in three beats over a green wash, a band of light crosses the card, and the buy's size pops at the
// card's top edge. Sells keep the short red glow. Only LANDED trades arrive here (the stream sends receipts only).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/starknet/tradeFlash.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a buy holds longer than a sell; the cap per card is unchanged", () => {
  assert.equal(F.flashMs("buy"), 1_600);
  assert.equal(F.flashMs("sell"), F.FLASH_MS);
  assert.equal(F.FLASH_MS, 600);
  assert.equal(F.FLASH_MAX_PER_S, 3, "a burst is never a strobe");
});

test("store: the buy's size rides with the flash and leaves with it; a sell or an unknown size shows none", () => {
  const c = read("lib/client/snLivePrices.ts");
  assert.match(c, /if \(x\.s === "buy" && Number\.isFinite\(x\.v\) && x\.v > 0\) F\.amt\.set\(x\.t, x\.v\); else F\.amt\.delete\(x\.t\);/);
  assert.match(c, /F\.on\.delete\(x\.t\); F\.amt\.delete\(x\.t\); bumpF\(\); \}, flashMs\(x\.s\)\)\);/, "cleared by the same timer");
  assert.match(c, /if \(F\.on\.size\) \{ F\.on\.clear\(\); F\.amt\.clear\(\); bumpF\(\); \}/, "a hidden tab drops both");
  assert.match(c, /if \(!Array\.isArray\(list\) \|\| !visible\(\)\) return;/, "a hidden tab queues nothing");
  assert.match(c, /export function useSnBuyAmount\(\): \(token: string\) => number \{/);
});

test("cards: the tag is on the grid card and the featured card, decorative, and restarts on a back-to-back buy", () => {
  // the grid card (MarketGrid.tsx) and the featured card (FeaturedCard.tsx since 2026-12-10, its own copy: an import would be a cycle)
  for (const g of [read("components/starknet/MarketGrid.tsx"), read("components/starknet/FeaturedCard.tsx")]) {
    assert.equal((g.match(/<BuyTag token=\{i\.token\} n=\{trade\} \/>/g) ?? []).length, 1);
    assert.match(g, /if \(!\(v > 0\) \|\| !n\.startsWith\("buy"\)\) return null;/, "nothing for a sell, nothing when idle");
    assert.match(g, /<span key=\{n\} aria-hidden className="sp-buy-tag num pointer-events-none absolute [^"]*" data-buy-tag>\+\{usd\(v\)\}<\/span>/);
    assert.doesNotMatch(g.slice(g.indexOf("function BuyTag"), g.indexOf("function BigBuyChip")), /aria-live|role="status"/, "never announced: it would read out every trade");
  }
});

test("css: three beats, a sweep, a popped tag; opacity and transform only on the card; reduced motion is the soft tint", () => {
  const css = read("app/globals.css");
  const a = css.indexOf("/* Buys on Discover's cards and rows");
  const blk = css.slice(a, css.indexOf("/* STARKPad's trending ticker", a));
  assert.ok(a > 0 && blk.length > 500);
  for (const sel of ["[data-grid-card]", "[data-featured-card]", "[data-market-row]"]) assert.ok(blk.includes(`${sel}[data-sp-trade^="buy"]::before`), sel);
  assert.match(blk, /\[data-grid-card\]\[data-sp-trade="buy-0"\]::before[^{]*\{ animation: sp-buy-a 1600ms ease-out; \}/);
  assert.match(blk, /\[data-grid-card\]\[data-sp-trade="buy-1"\]::before[^{]*\{ animation: sp-buy-b 1600ms ease-out; \}/, "the parity restarts it");
  assert.match(blk, /:not\(\[data-sp-flash\]\)::after/, "the big-buy pulse keeps its own ::after");
  assert.doesNotMatch(blk, /\[data-market-row\][^,{]*::after/, "rows: no sweep (the row's ::after is the big-buy edge)");
  assert.doesNotMatch(blk, /\b(width|height|margin|padding|top|left|right|bottom):\s*[^0;]/, "nothing that reflows");
  const rm = blk.slice(blk.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(rm, /::after \{ display: none; \}/);
  assert.match(rm, /\.sp-buy-tag \{ animation: sp-trade-soft-a 1600ms ease-out both; \}/);
  assert.doesNotMatch(rm, /transform/);
  // the sell glow and the shared rule are as they were
  assert.match(css, /\[data-sp-trade\$="-0"\]::before \{ animation: sp-trade-a 600ms ease-out; \}/);
  assert.match(css, /\[data-sp-trade\^="sell"\]::before \{ box-shadow: 0 0 0 2px rgba\(255, 92, 92/);
});
