// Bridge route choice (lib/starknet/bridgeRank.ts): the default is the fastest within 2% of the best net; the plan memo
// shares in-flight work and never caches failures; the deadline stops one stalled provider.
// Numbers are the planner's live answers on 2026-12-07 (1% platform fee on, CCTP relayer on).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FASTEST_BAND, etaText, fallbackRoutes, memo, rankInto, withDeadline, withoutRoute } from "../lib/starknet/bridgeRank.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const r = (id, recv, seconds, tags = [], inputUsd = 100, priced = true) => ({ id, receive: String(Math.round(recv * 1e6)), receiveDecimals: 6, inputUsd, outputUsd: priced ? recv : 0, seconds, tags });

// Base -> Starknet USDC, as the planner ordered them ("Best price" = CCTP standard, ~18.6 min).
const base100 = [r("cctp-6-standard", 99, 1118, ["Zero bridge fee", "Best price"]), r("cctp-6-fast", 98.987129, 58, ["Circle CCTP"]), r("ls-BASE_MAINNET-USDC-USDC+fee", 98.936244, 10, ["Fastest"])];
const base1000 = [r("cctp-6-standard", 990, 1118, ["Zero bridge fee", "Best price"], 1000), r("cctp-6-fast", 989.871299, 58, ["Circle CCTP"], 1000), r("ls-BASE_MAINNET-USDC-USDC+fee", 989.829324, 10, ["Fastest"], 1000)];

// Owner rule 2026-12-08 (latest): go for the fastest, among routes within 2% of the most net received (gas paid
// outside the amount counts); the route landing the most stays tagged "Best price".
test("$100 from Base: Layerswap (10 s) is the default; CCTP standard (18.6 min, lands most) is tagged Best price", () => {
  const out = rankInto(base100);
  assert.equal(out[0].id, "ls-BASE_MAINNET-USDC-USDC+fee");
  assert.deepEqual(out[0].tags, ["Recommended"]);
  const std = out.find((x) => x.id === "cctp-6-standard");
  assert.ok(std.tags.includes("Best price") && std.tags.includes("Zero bridge fee"));
  assert.deepEqual(out.slice(1).map((x) => x.id), ["cctp-6-standard", "cctp-6-fast"], "then most received first");
  assert.equal(out.length, 3);
  assert.equal(rankInto(base1000)[0].id, "ls-BASE_MAINNET-USDC-USDC+fee");
});

test("the 2% guard: a faster route that costs more than 2% of the money is not the default", () => {
  const out = rankInto([r("fast", 4800, 10, [], 5000), r("slow", 5000, 60, [], 5000)]);
  assert.equal(out[0].id, "slow");
  assert.ok(out[1].tags.includes("Fastest"));
  assert.equal(FASTEST_BAND, 0.02);
});

test("net, not headline: gas paid outside the amount counts (same speed -> the one that nets more)", () => {
  const a = { ...r("cheap-fee-dear-gas", 99, 30), breakdown: [{ kind: "fee", usd: 0.1 }, { kind: "gas", usd: 0.5 }] };
  const b = { ...r("dear-fee-cheap-gas", 98.8, 30), breakdown: [{ kind: "fee", usd: 0.3 }, { kind: "gas", usd: 0.05 }] };
  assert.equal(rankInto([a, b])[0].id, "dear-fee-cheap-gas", "98.75 net beats 98.50 net");
});

test("Solana / BSC: one route is simply Recommended", () => {
  const out = rankInto([r("ls-SOLANA_MAINNET-USDC-USDC+snfee", 98.936763, 11, ["Best price"])]);
  assert.deepEqual(out[0].tags, ["Recommended"]);
  assert.deepEqual(rankInto([]), []);
});

test("input is not mutated; ranking tags are recomputed, other tags kept", () => {
  const copy = JSON.parse(JSON.stringify(base100));
  rankInto(base100);
  assert.deepEqual(base100, copy);
});

test("unpriced routes: valued at the best route's rate when one is priced; else received units, same 2% band", () => {
  assert.equal(rankInto([r("a", 99, 1118, [], 100, true), r("b", 98.94, 10, [], 100, false)])[0].id, "b");
  assert.equal(rankInto([r("a", 99, 1118, [], 0, false), r("c", 90, 5, [], 0, false)])[0].id, "a", "10% less is never the default");
});

test("fallback: the failed route is dropped and the next best leads, re-ranked", () => {
  const out = fallbackRoutes(base100, "ls-BASE_MAINNET-USDC-USDC+fee");
  assert.deepEqual(out.map((x) => x.id), ["cctp-6-fast", "cctp-6-standard"], "the next fastest in the band leads");
  assert.ok(out[0].tags.includes("Recommended"));
  const w = withoutRoute([{ id: "a", tags: ["Recommended"] }, { id: "b", tags: ["Fastest"] }], "a");
  assert.deepEqual(w, [{ id: "b", tags: ["Recommended", "Fastest"] }]);
  assert.deepEqual(withoutRoute([{ id: "a", tags: [] }], "a"), []);
});

test("etaText: plain arrival time, '-' when unknown", () => {
  assert.equal(etaText(10), "under a minute");
  assert.equal(etaText(58), "under a minute");
  assert.equal(etaText(90), "about 2 min");
  assert.equal(etaText(1118), "about 19 min");
  assert.equal(etaText(0), "-");
  assert.equal(etaText(NaN), "-");
});

test("memo: shares in-flight work, serves within the TTL, never caches a failure", async () => {
  const m = memo(15_000);
  let calls = 0;
  const slow = () => new Promise((res) => setTimeout(() => res(++calls), 20));
  const [a, b] = await Promise.all([m("k", slow), m("k", slow)]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await m("k", slow), 1, "cached");
  assert.equal(await m("k", slow, Date.now() + 16_000), 2, "expired -> asked again");
  let fails = 0;
  await assert.rejects(m("bad", async () => { fails++; throw new Error("down"); }));
  await assert.rejects(m("bad", async () => { fails++; throw new Error("down"); }));
  assert.equal(fails, 2);
});

test("withDeadline: a stalled provider becomes a 503 instead of a hanging page", async () => {
  const t = Date.now();
  await assert.rejects(withDeadline(new Promise(() => {}), 30, "slow"), (e) => e.status === 503 && e.message === "slow");
  assert.ok(Date.now() - t < 500);
  assert.equal(await withDeadline(Promise.resolve(7), 30, "slow"), 7);
});

test("wiring: the plan API memoizes, bounds and re-ranks; Layerswap quotes are cached and bounded; the UI says it plainly", () => {
  const api = read("app/api/starknet/route/route.ts");
  assert.match(api, /planOnce\(planKey\(body\.plan\), \(\) => withDeadline\(planRoutes\(body\.plan\), PLAN_DEADLINE_MS/);
  assert.match(api, /routes: rankInto\(r\.routes\)/);
  const br = read("lib/server/starknet/bridge.ts");
  assert.match(br, /QUOTE_TIMEOUT_MS = 6_000/);
  assert.match(br, /\(`\/quote\?\$\{q\}`, undefined, QUOTE_TIMEOUT_MS\)/);
  assert.match(br, /lsTimedOut\(e\) \? Promise\.reject\(e\) : go\(\)/, "a timed-out request is not retried");
  // identical quotes joined and bounded (lib/starknet/lsBudget.ts Joiner: a failed one leaves it, tested in
  // scripts/starknet-bridge-budget.test.mjs)
  assert.match(br, /const quotes = new Joiner<BridgeQuote>\(\{ ttlMs: QUOTE_TTL_MS, max: 400 \}\)/, "quotes joined and bounded");
  assert.match(br, /return quotes\.run\(q\.toString\(\), \(\) => quoteOnce\(q\)/);
  const ui = read("components/starknet/BridgeAny.tsx");
  assert.match(ui, /You receive \{fmtN\(Number\(route\.receive\) \/ 10 \*\* route\.receiveDecimals\)\} \{route\.receiveSymbol\} in \{etaText\(route\.seconds\)\}/);
  // Off-limits files are untouched by this feature.
  assert.doesNotMatch(read("lib/server/starknet/router.ts"), /bridgeRank/);
});
