// Same-block bundle buys of a POOL token (2026-12-11 live, token 0x0487ac27…3d63, block 19363525): 3 wallets, 1 landed,
// 2 reverted CLEAR_AT_LEAST_MINIMUM. The curve path set each wallet's minimum from its worst landing position; the swap
// path kept each SOLO quote minimum, so on a thin pool every wallet after the first one or two failed. Pinned here:
// the swap minimum rewrite (Ekubo / AVNU / router), the worst-position math against a constant-product pool where every
// leg lands in any order, the run-impact figure the confirm shows, and the adapter wiring. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const G = await import("../lib/starknet/bundleGuard.ts");

const ROUTER = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e", AVNU = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
const ME = "0x0123", TOK = "0x0487ac27fb034ba336328c23018d920fa68c02c5290eb94d14b4143a53d33d63", STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const roles = { [ROUTER]: "ekuboRouter", [AVNU]: "avnu" };
const u = (v) => ["0x" + (v & ((1n << 128n) - 1n)).toString(16), "0x" + (v >> 128n).toString(16)];
const ekubo = (min, to = ME) => [
  { contract_address: STRK, entry_point: "transfer", calldata: [ROUTER, ...u(10n ** 18n)] },
  { contract_address: ROUTER, entry_point: "swap", calldata: ["0x1", "0x2"] },
  { contract_address: ROUTER, entry_point: "clear_minimum_to_recipient", calldata: [TOK, ...u(min), to] },
  { contract_address: ROUTER, entry_point: "clear", calldata: [STRK] },
];

test("withSwapMinimum rewrites the ONE Ekubo minimum that pays this token to this wallet, and nothing else", () => {
  const c = ekubo(1000n), out = G.withSwapMinimum(c, roles, ME, TOK, 777n);
  assert.ok(out);
  assert.equal(G.minimumTo(out, ME, TOK, roles, STRK), 777n);
  assert.deepEqual(out.filter((_, i) => i !== 2), c.filter((_, i) => i !== 2));
  assert.equal(out[2].calldata.length, 4);
  assert.equal(G.withSwapMinimum(ekubo(1000n, "0x0999"), roles, ME, TOK, 777n), null, "another recipient: not rewritten");
  assert.equal(G.withSwapMinimum([...ekubo(1n), ekubo(1n)[2]], roles, ME, TOK, 777n), null, "two minimums: not rewritten");
  assert.equal(G.withSwapMinimum(c, roles, ME, TOK, 0n), null);
  const av = [{ contract_address: AVNU, entry_point: "multi_route_swap", calldata: [STRK, ...u(5n), TOK, ...u(9n), ...u(8n), ME, "0x0", "0x0", "0x0"] }];
  assert.equal(G.minimumTo(G.withSwapMinimum(av, roles, ME, TOK, 6n), ME, TOK, roles, STRK), 6n);
});

test("worst-position minimums land for every wallet in any order on a thin constant-product pool; solo ones do not", () => {
  const x0 = 70_000n * 10n ** 18n, y0 = 10n ** 27n, fee = 9_970n; // ~1,350 STRK moves it ~2% (the live pool)
  const out = (x, y, a) => (y * a * fee) / (x * 10_000n + a * fee);
  const amt = [1350n, 1200n, 1500n, 1350n, 900n, 1400n, 1350n, 1100n, 1300n, 1450n, 1350n, 1250n, 1350n, 1000n, 1350n, 1500n, 1350n, 1200n, 1350n, 1300n].map((a) => a * 10n ** 18n);
  const total = amt.reduce((a, b) => a + b, 0n), slip = 300;
  const solo = amt.map((a) => out(x0, y0, a));
  const worst = G.batchWorstExpected(out(x0, y0, total), amt.map((a) => out(x0, y0, total - a)), solo);
  const run = (mins) => { let x = x0, y = y0, ok = 0; for (const i of [...amt.keys()].reverse()) { const o = out(x, y, amt[i]); if (o >= mins[i]) { ok++; x += amt[i]; y -= o; } } return ok; };
  assert.equal(run(worst.map((w) => G.floorOf(w, slip))), 20, "every wallet lands, even last in the block");
  assert.ok(run(solo.map((s) => G.floorOf(s, slip))) < 5, "solo minimums: most revert (the live bug)");
  worst.forEach((w, i) => assert.ok(w <= solo[i]), "never above the solo quote");
  // the same with the run quotes from another source than the fills (venue quote 5% above the dry runs): scaled, every
  // wallet still lands; the unscaled difference would sit above what lands
  const venue = (a) => (out(x0, y0, a) * 105n) / 100n;
  const scaled = G.scaledWorstExpected(venue(total), amt.map((a) => venue(total - a)), amt.map(venue), solo);
  assert.equal(run(scaled.map((w) => G.floorOf(w, slip))), 20, "scaled: every wallet lands");
  scaled.forEach((w, i) => assert.ok(w <= solo[i] && w * 1000n >= worst[i] * 999n, "scaled = the same-source worst"));
  assert.deepEqual(G.scaledWorstExpected(null, [1n], [1n], [1n]), [null]);
  const bps = G.runImpactBps(total, out(x0, y0, total), amt.map((a, i) => ({ amountIn: a, out: solo[i] })));
  assert.ok(bps > 2_000 && bps < 4_000, `run impact ${bps} bps is shown (≈27%)`);
  assert.equal(G.runImpactBps(total, null, []), null);
});

test("adapter: pool-token runs quote the total and total-minus-each, use the worst position, and show the run impact", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts");
  // run quotes: on chain against ONE Ekubo pool (exact differences); venue quote-only plans only when there is no pool
  assert.match(A, /fetch\(withBase\("\/api\/starknet\/swap\/pool-quotes"\)/);
  assert.match(A, /j\.pool === true && Array\.isArray\(j\.outs\) && j\.outs\.length === amounts\.length \? [\s\S]{0,160}: await fallback\(\)/);
  const R = read("app/api/starknet/swap/pool-quotes/route.ts");
  assert.match(R, /const best = await pairPool\(sell, buy, largest\);[\s\S]*getLaunch\(tok\)|getLaunch\(tok\)[\s\S]*const best = await pairPool\(sell, buy, largest\);/);
  assert.match(R, /await quoteSwap\(best\.key, sell, into\[i\]\)/, "every amount on the same pool key");
  assert.doesNotMatch(R, /planSwap|addInvoke|execute/, "reads only");
  // (the venue fallback path) started alongside the plans (no time added before the confirm), awaited only in step 2c
  assert.ok(A.indexOf("runQuotesP = runAsk.length") > 0 && A.indexOf("runQuotesP = runAsk.length") < A.indexOf("plans = await planBatch<Plan>(sized.map(planLeg))"));
  assert.match(A, /scaledWorstExpected\(qT, runAmt\.map\(\(a\) => \(runTotal - a > 0n \? q\.get\(runTotal - a\) \?\? null : 0n\)\), runAmt\.map\(\(a\) => q\.get\(a\) \?\? null\), expected\)/);
  assert.match(A, /withSwapMinimum\(plan\.calls, contracts, x\.l\.wallet\.address, p\.side === "buy" \? token : STRK\.address, floorOf\(ex, slip\)\)/);
  assert.match(A, /p\.confirm\(\{ \.\.\.runCost\(go\.map\(\(r\) => r\.cost\)\), \.\.\.\(impactBps !== null \? \{ impactBps \} : \{\}\), \.\.\.\(spread \? \{ spread \} : \{\}\) \}\)/);
  assert.match(read("components/bundle/StarknetDesk.tsx"), /row\("Price impact of the whole run"/);
  assert.match(read("app/api/starknet/swap/batch/route.ts"), /leg\.quoteOnly === true \? \{ quoteOnly: true \}/);
});
