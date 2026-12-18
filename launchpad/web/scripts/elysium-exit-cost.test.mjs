// Elysium -> HyperEVM: every way out states its cost before signing (owner 2026-11-11: "for elysium to hyperevm, must be the
// cheapest way to bridge"). Relay's fee there moved 2.7% -> 6.7% in two days, so the picker quotes it live instead of a fixed
// range; the free canonical exit and what waiting saves stand next to it. Measured route table: shared notes elysium-exit-routes.md.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const load = () => import("../lib/bridge/elysiumExit.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("cost of a same-token exit, exact on bigints: the 2026-11-11 Relay quotes", async () => {
  const { exitCostPct } = await load();
  assert.equal(exitCostPct(10n ** 18n, 933204920771429438n), 6.6795, "1 HYPE -> 0.9332 HYPE");
  assert.equal(exitCostPct(100_000_000n, 94_838_000n), 5.162, "100 USDC -> 94.838 USDC");
  assert.equal(exitCostPct(10n ** 19n, 10085636374502096254n), -0.8563, "a solver bonus reads negative");
  assert.equal(exitCostPct(0n, 1n), null);
  assert.equal(exitCostPct(1n, -1n), null);
});

test("labels: live %, a bonus, unknown is '-', no fixed range", async () => {
  const { costLabel, instantNote } = await load();
  assert.equal(costLabel(6.6795), "6.7%");
  assert.equal(costLabel(0.04), "under 0.1%");
  assert.equal(costLabel(-0.86), "a 0.9% bonus");
  assert.equal(costLabel(null), "-");
  assert.equal(costLabel(NaN), "-");
  assert.equal(instantNote(6.6795), "Seconds · Relay's own fee 6.7% now · UniPad adds none");
  assert.match(instantNote(null), /shown below/);
});

test("what waiting saves, in coins, only when it matters", async () => {
  const { waitSaves } = await load();
  assert.equal(waitSaves(6.6795, "HYPE", "5.6 days"), "Instant costs 6.7% right now. Waiting 5.6 days with Elysium's own bridge costs gas only, under $0.01: it saves about 0.67 HYPE per 10 HYPE.");
  assert.match(waitSaves(5.162, "USDC", "5.6 days"), /saves about 52 USDC per 1,000 USDC\.$/);
  assert.equal(waitSaves(0.3, "HYPE", "5.6 days"), null, "not worth a line under 0.5%");
  assert.equal(waitSaves(null, "HYPE", "5.6 days"), null);
  assert.equal(waitSaves(-0.9, "HYPE", "5.6 days"), null);
});

test("wiring: Elysium USDC leaves instantly too; the picker shows the live cost and the savings; no fixed % left", () => {
  const relayBuy = src("lib/relayBuy.ts");
  assert.match(relayBuy, /evmUsdc\(99901, "Elysium", "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"\)/, "Relay origin (four-way quotes 2026-11-11)");
  const ub = src("components/UnifiedBridge.tsx");
  assert.match(ub, /const elyOutPct = useElysiumInstantCost\(ely\?\.leg\.symbol \?\? null, evmOwner, ely\?\.leg\.dir === "out"\);/, "a hook at component level, never inside the render IIFE");
  assert.match(ub, /const fastOut = ely\.leg\.dir === "out" && !!elyOrigin && !!hopOrigin;/, "HYPE and USDC, not HYPE only");
  assert.match(ub, /instantNote\(elyOutPct\)/);
  assert.match(ub, /waitSaves\(elyOutPct, ely\.leg\.symbol, elyWait\)/, "with the wait read from the rollup, and no line at all while it is unread");
  assert.doesNotMatch(ub, /~1-3%|~2-3%|\(~1% fee\)/, "Relay's cost is quoted, never a stale fixed range");
  const hook = src("lib/client/elysiumExitCost.ts");
  assert.match(hook, /const TTL_MS = 60_000;/, "one reference quote a minute, shared");
  assert.match(hook, /user \?\? QUOTE_ONLY_USER/, "works before a wallet connects");
  assert.doesNotMatch(src("lib/bridge/elysium.ts"), /Neither Relay nor LI\.FI serves Elysium/, "stale claim removed");
});

test("the cost module stays import-free so this file loads it bare", () => {
  assert.doesNotMatch(src("lib/bridge/elysiumExit.ts"), /^import /m);
});
