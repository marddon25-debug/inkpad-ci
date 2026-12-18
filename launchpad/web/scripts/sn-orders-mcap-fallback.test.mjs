// Owner bug 2026-12-14 (live on u92): TP / SL could not be placed on a terminal token. The card defaulted to a
// market-cap trigger, the server had no market cap for the token (its price read had not answered), and the order
// was refused with "This token's market cap can't be read: set the trigger on its price instead." A dead end.
// Now: the same trigger is stored on the price (from the page's own equivalent), the ticket is on price while the
// page has no market cap, and the page hands the card its own price so presets and lines always have one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const O = await import("../lib/starknet/orderOps.ts");
const src = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const base = { chain: "starknet", maker: "0x1", token: "0x2", symbol: "T", side: "sell", amount: "1", slippageBps: 100 };

test("repro: a market-cap TP with no market cap on the server is placed on its price, not refused", () => {
  // the page read price 0.002 and market cap 2M together; the owner typed a 3M market-cap take-profit
  const eq = O.snPriceEq(3_000_000, 0.002, 2_000_000);
  assert.ok(Math.abs(eq - 0.003) < 1e-12);
  const r = O.snMcapFallback({ ...base, kind: "limit", role: "tp", basis: "mcap", limitPrice: 3_000_000, priceEq: { limit: eq } }, 0);
  assert.ok(!("error" in r), "old code refused here");
  assert.equal(r.input.basis, "price");
  assert.ok(Math.abs(r.input.limitPrice - 0.003) < 1e-12);
  assert.equal(r.fromMcap, 3_000_000);
});
test("a stop-loss, a bracket and a % move convert too", () => {
  const sl = O.snMcapFallback({ ...base, kind: "stop", role: "sl", basis: "mcap", limitPrice: 1_000_000, priceEq: { limit: 0.001 } }, 0);
  assert.equal(sl.input.basis, "price"); assert.equal(sl.input.limitPrice, 0.001);
  const br = O.snMcapFallback({ ...base, kind: "bracket", basis: "mcap", tpPrice: 3e6, slPrice: 1e6, priceEq: { tp: 0.003, sl: 0.001 } }, 0);
  assert.deepEqual([br.input.basis, br.input.tpPrice, br.input.slPrice], ["price", 0.003, 0.001]);
  const mv = O.snMcapFallback({ ...base, kind: "move", basis: "mcap", movePct: 20 }, 0);
  assert.equal(mv.input.basis, "price");
});
test("a market cap the server CAN read is left alone; price orders, DCA and trailing are never touched", () => {
  const a = { ...base, kind: "limit", basis: "mcap", limitPrice: 3e6, priceEq: { limit: 0.003 } };
  assert.equal(O.snMcapFallback(a, 2e6).input, a);
  for (const x of [{ ...base, kind: "limit", basis: "price", limitPrice: 1 }, { ...base, kind: "dca", basis: "mcap" }, { ...base, kind: "trailing", basis: "mcap" }]) assert.equal(O.snMcapFallback(x, 0).input, x);
});
test("only a request with no usable equivalent is told to use the price (an old page); nonsense is not trusted", () => {
  for (const priceEq of [undefined, {}, { limit: 0 }, { limit: -1 }, { limit: NaN }, { limit: Infinity }, { limit: "0.003" }])
    assert.equal(O.snMcapFallback({ ...base, kind: "limit", basis: "mcap", limitPrice: 3e6, priceEq }, 0).error, O.SN_MCAP_UNREAD);
  assert.equal(O.snMcapFallback({ ...base, kind: "bracket", basis: "mcap", tpPrice: 3e6, slPrice: 1e6, priceEq: { tp: 0.001, sl: 0.003 } }, 0).error, O.SN_MCAP_UNREAD, "tp under sl");
  assert.equal(O.snPriceEq(3e6, 0, 2e6), 0); assert.equal(O.snPriceEq(3e6, 0.002, 0), 0);
});
test("the ticket: market cap only while the page has one", () => {
  assert.equal(O.snBasisFor("mcap", null), "price");
  assert.equal(O.snBasisFor("mcap", { priceUsd: 1, mcapUsd: 0 }), "price");
  assert.equal(O.snBasisFor("mcap", { priceUsd: 1, mcapUsd: 5 }), "mcap");
  assert.equal(O.snBasisFor("price", { priceUsd: 1, mcapUsd: 5 }), "price");
});
test("wiring: server converts instead of refusing; card, list, route and page carry the equivalent", () => {
  const srv = src("lib/server/starknet/conditions.ts"), card = src("components/starknet/orders/SnOrdersCard.tsx"), list = src("components/starknet/orders/SnOrderList.tsx");
  assert.match(srv, /const fb = snMcapFallback\(input, seedMcap\);/);
  assert.doesNotMatch(srv, /refuse\("This token's market cap can't be read/);
  assert.match(srv, /delete input\.priceEq;/, "never stored");
  assert.match(srv, /order\.fromMcap = fromMcap/);
  assert.match(src("app/api/starknet/conditions/route.ts"), /priceEq: b\.priceEq && typeof b\.priceEq === "object"/);
  assert.match(card, /const basis = snBasisFor\(basisPref, now\);/);
  assert.equal(card.split('disabled={b === "mcap" && !supplyK}').length, 3, "both basis chip rows");
  assert.equal(card.split("priceEq: {").length, 5, "ladder TPs, ladder SL, single order, chart drag");
  assert.match(card, /pageQuote && pageQuote\.priceUsd > 0/);
  // quick buttons and a chart-drawn line were always on price
  assert.match(card, /role: quick\.role, amount: pctAmount\(share\), sizePct: share, slippageBps: slip, basis: "price"/);
  assert.match(card, /role: k, amount: pctAmount\(share\), sizePct: share, slippageBps: slip, basis: "price"/);
  assert.match(list, /o\.basis === "mcap" \? \{ priceEq:/);
  assert.match(list, /set on price \(you typed/);
  assert.match(src("app/(site)/terminal/[address]/page.tsx"), /pageQuote=\{s \? \{ priceUsd: s\.priceUsd, mcapUsd: s\.mcapUsd \} : null\}/);
});
