// Every landed trade flashes its token's card (owner 2026-12-07: "on every single buy or sell, it needs to show in the
// dapp on the token card with a flashy green highlight or red"): lib/starknet/tradeFlash.ts, priceBus `trade` events,
// the stream's `t` event, the client's cap / hidden-tab rule and the four surfaces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./alias-hook.mjs", import.meta.url));
const F = await import("../lib/starknet/tradeFlash.ts");
const B = await import("../lib/starknet/priceBus.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOW = 1_800_000_000;
const leg = (o) => ({ time: NOW - 5, side: "buy", priceUsd: 1, tokenAmount: 100, quoteAmount: 10, valueUsd: 20, trader: "0xw1", txHash: "0xaa", pool: "0x1:0x2:1", ...o });

test("every landed trade, merged per tx: buys and sells, any size; pending and old never", () => {
  const got = F.tradeEventsOf([
    leg({ txHash: "0x1", valueUsd: 3, pool: "0x1:0x2:1" }),
    leg({ txHash: "0x1", valueUsd: 2, pool: "0x1:0x2:2" }),
    leg({ txHash: "0x2", side: "sell", valueUsd: 0.4, time: NOW - 1 }),
    leg({ txHash: "0x3", pending: true }),
    leg({ txHash: "0x4", time: NOW - F.TRADE_MAX_AGE_S - 1 }),
    leg({ txHash: "0x5", valueUsd: NaN, time: NOW - 2 }),
  ], NOW);
  assert.deepEqual(got.map((x) => [x.txHash, x.side, x.valueUsd]), [["0x1", "buy", 5], ["0x5", "buy", 0], ["0x2", "sell", 0.4]], "two pool legs = one flash; unknown USD still flashes");
});

test("cap: at most 3 flashes per second per card; other cards unaffected; the window slides", () => {
  const h = new Map();
  const r = [0, 100, 200, 300, 400].map((t) => F.admitFlash(h, "0xa", t));
  assert.deepEqual(r, [true, true, true, false, false]);
  assert.equal(F.admitFlash(h, "0xb", 400), true, "per card");
  assert.equal(F.admitFlash(h, "0xa", 1_001), true, "a second later");
  assert.equal(F.FLASH_MS, 600);
  assert.equal(F.flashAttr("buy", 1), "buy-1");
  assert.equal(F.flashAttr("sell", 2), "sell-0", "the parity alternates so the next flash restarts");
});

test("bus: each trade once per process, batched; the stream sends `t` for wanted tokens", async () => {
  const got = [];
  const off = B.subscribeTrades((b) => got.push(b));
  const x = { token: "0x0abc", side: "buy", valueUsd: 12.345, txHash: "0x0f1", time: NOW };
  assert.equal(B.publishTrade(x), true);
  assert.equal(B.publishTrade({ ...x, token: "0xabc", txHash: "0xf1" }), false, "the same trade read again");
  assert.equal(B.publishTrade({ ...x, side: "sell" }), true, "the other side of the same tx is its own trade");
  await sleep(B.TRADE_COALESCE_MS + 60);
  off();
  assert.equal(got.length, 1, "one batch");
  assert.deepEqual(got[0][0], { t: "0xabc", s: "buy", v: 12.35, h: "0xf1", at: NOW });
  const r = read("app/api/starknet/prices/stream/route.ts");
  assert.match(r, /detachTrades = subscribeTrades\(\(batch\) => \{\n\s+const mine = want \? batch\.filter\(\(x\) => want\.has\(x\.t\)\) : batch;\n\s+if \(mine\.length\) send\("t", mine\);/);
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /if \(chain === "starknet" && landed\.length\) for \(const x of tradeEventsOf\(landed,/, "landed only, every Starknet token");
  assert.match(ix, /for \(const x of tradeEventsOf\(legsAll, nowSec\)\) publishTrade\(\{ token, \.\.\.x \}\);/, "curve trades too");
});

test("client: hidden tab queues nothing, cap per card, four surfaces, reduced motion softer", () => {
  const c = read("lib/client/snLivePrices.ts");
  assert.match(c, /if \(!Array\.isArray\(list\) \|\| !visible\(\)\) return; \/\/ a hidden tab queues nothing/);
  assert.match(c, /if \(!admitFlash\(F\.hist, x\.t, now\)\) continue;/);
  assert.match(c, /else \{ stopAll\(\); clearFlashes\(\); \}/);
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.equal((grid.match(/data-sp-trade=\{trade\}/g) || []).length, 1, "grid card");
  assert.equal((read("components/starknet/FeaturedCard.tsx").match(/data-sp-trade=\{trade\}/g) || []).length, 1, "featured card (its own file since 2026-12-10)");
  assert.match(read("components/starknet/StarkpadTrendingBar.tsx"), /data-sp-trade=\{trade\(i\.token\)\}/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /data-terminal-header data-sp-trade=\{starknet \? tradeFlash\(d\.address\) : undefined\}/);
  const css = read("app/globals.css");
  assert.match(css, /\[data-sp-trade\$="-0"\]::before \{ animation: sp-trade-a 600ms ease-out; \}/);
  assert.match(css, /\[data-sp-trade\^="sell"\]::before \{ box-shadow: 0 0 0 2px rgba\(255, 92, 92/);
  const rm = css.slice(css.indexOf("[data-sp-trade]"));
  assert.match(rm, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-sp-trade\^="buy"\]::before \{ box-shadow: inset/);
  assert.doesNotMatch(rm.slice(0, rm.indexOf("sp-trade-soft-b {")), /\b(width|height|margin|padding|transform):/, "opacity only, no reflow");
});
