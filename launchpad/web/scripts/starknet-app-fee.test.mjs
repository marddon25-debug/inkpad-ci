// STARKPad's 1% swap fee on Starknet, offline: the rate is STARKPAD_SWAP_FEE_BPS in fees.ts, it is charged
// ON TOP of a token's on-chain platform fee on the swap planner's routes, curve-pad trades pay none,
// curve bundles add exactly appFeeOf(sum of legs) as one STRK transfer, a dust fee adds no call,
// and a bridge's arrival swap keeps the bridge rate (STARKPAD_FEE_BPS, 1%). The chain is a mocked
// JSON-RPC (nothing leaves this process, nothing is signed or sent).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const ROOT = new URL("..", import.meta.url).pathname;
const FEE = "0x0" + "5".repeat(63);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-appfee-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: FEE, STARKPAD_ROUTER: "" });
delete process.env.STARKPAD_FEE_BPS;
delete process.env.VERCEL;
process.chdir(TMP);

const { hash } = await import("starknet");
const AF = await import("../lib/appFee.ts");
const F = await import("../lib/server/starknet/fees.ts");
const SW = await import("../lib/server/starknet/swap.ts");
const CV = await import("../lib/server/starknet/curve.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const C = await import("../lib/starknet/constants.ts");
const E = await import("../lib/starknet/encode.ts");
const { V6 } = await import("../lib/starknet/v2.ts");

const STRK = C.STRK.address;
const PLAIN = "0x00" + "a1".repeat(31);
const ONCHAIN = "0x00" + "b2".repeat(31);
const CURVE_TOKEN = "0x00" + "c3".repeat(31);
const TAKER = "0x00" + "d4".repeat(31);
const NOW = 1_800_000_000;

// ── a mocked Starknet node ─────────────────────────────────────────────────────────────────────
const SEL = new Map(["decimals", "symbol", "name", "quote_swap", "position_of_token", "terms", "get_launch", "get_curve", "receivers", "quote_buy_exact_in", "balance_of"].map((n) => [BigInt(hash.getSelectorFromName(n)), n]));
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const u = (v) => [E.hexFelt(BigInt(v) & ((1n << 128n) - 1n)), E.hexFelt(BigInt(v) >> 128n)];
const curve0 = CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote));
function call(addr, name, cd) {
  const a = BigInt(addr);
  if (name === "decimals") return ["0x12"];
  if (name === "symbol") return ["0x4d454d45"];
  if (name === "name") return ["0x4d656d65"];
  if (name === "position_of_token" && V6 && a === BigInt(V6.locker)) return [BigInt(cd[0]) === BigInt(ONCHAIN) ? "0x7" : "0x0"];
  if (name === "terms" && V6 && a === BigInt(V6.locker)) return ["0x0", "0x64"]; // 1% on-chain platform fee
  if (name === "quote_swap") {
    // out = 2x the input, whichever side: [amount0 mag, sign, amount1 mag, sign]
    const amt = BigInt(cd[cd.length - 2]);
    const tokenIn = BigInt(cd[cd.length - 3]);
    return tokenIn === BigInt(cd[0]) ? [E.hexFelt(amt), "0x0", E.hexFelt(2n * amt), "0x1"] : [E.hexFelt(2n * amt), "0x1", E.hexFelt(amt), "0x0"];
  }
  if (a === BigInt(CP.CURVE.pad) && BigInt(cd[0] ?? 0) === BigInt(CURVE_TOKEN)) {
    if (name === "get_launch") return ["0x1", TAKER, STRK, E.hexFelt(NOW - 3600), "0x64", "0x1e", "0x1f40", ...u(CP.CURVE.defaultVirtualQuote), "0x0", "0x0", ...u(0), "0x0", "0x0", "0x0", "0x0", TAKER];
    if (name === "get_curve") return [...u(curve0.virtualTokenReserves), ...u(curve0.virtualQuoteReserves), ...u(curve0.realTokenReserves), ...u(curve0.realQuoteReserves), ...u(CP.TOTAL_SUPPLY), "0x0", "0x0"];
    if (name === "receivers") return [TAKER, "0x0", TAKER, "0x0", "0x0", "0x0"];
    if (name === "quote_buy_exact_in") { const amt = BigInt(cd[1]); return [...u(amt * 1000n), ...u(amt), ...u(amt / 100n), ...u(amt * 3n / 1000n), ...u(0), ...u(amt)]; }
  }
  return null;
}
let rpcCalls = [];
let httpHook = null;
globalThis.fetch = async (url, init) => {
  if (httpHook) { const r = await httpHook(String(url), init); if (r) return r; }
  const body = init?.body && /^\s*\{/.test(String(init.body)) ? JSON.parse(init.body) : null;
  if (!body?.jsonrpc) return json({ error: "offline" }, 404); // AVNU, Ekubo's API, price feeds: no answer
  const ok = (result) => json({ jsonrpc: "2.0", id: body.id, result });
  const err = (code, message) => json({ jsonrpc: "2.0", id: body.id, error: { code, message } });
  rpcCalls.push(body.method);
  if (body.method === "starknet_getClassHashAt") return BigInt(body.params.contract_address) === BigInt(CP.CURVE.pad) ? ok(CP.CURVE.padClass) : err(20, "Contract not found");
  if (body.method === "starknet_getNonce") return err(20, "Contract not found"); // undeployed: no dry run
  if (body.method === "starknet_getBlockWithTxHashes") return ok({ timestamp: NOW });
  if (body.method === "starknet_call") {
    const r = body.params.request;
    const res = call(r.contract_address, SEL.get(BigInt(r.entry_point_selector)), r.calldata);
    return res ? ok(res) : err(40, "Contract error");
  }
  return err(40, "unsupported");
};
const withEnv = async (vars, f) => {
  const save = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await f(); } finally { for (const [k, v] of Object.entries(save)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
const transfersTo = (calls, to) => calls.filter((c) => c.entry_point === "transfer" && E.sameAddress(c.calldata[0], to));
const amountOf = (c) => BigInt(c.calldata[1]) + (BigInt(c.calldata[2]) << 128n);

// ── the launch's share of supply: its own setting (owner rule 2026-10-29) ─────────────────────
test("STARKPAD_SUPPLY_BPS: 0.5% by default, independent of STARKPAD_FEE_BPS (bridge + swap cap unchanged)", async () => {
  assert.equal(F.STARKPAD_SUPPLY_BPS, 50);
  assert.equal(F.supplyShareBps(), 50);
  await withEnv({ STARKPAD_SUPPLY_BPS: "0" }, () => { assert.equal(F.supplyShareBps(), 0); assert.equal(F.feeConfig().bps, 100); assert.equal(F.swapFeeBps(), 100); });
  await withEnv({ STARKPAD_SUPPLY_BPS: "100" }, () => assert.equal(F.supplyShareBps(), 100));
  await withEnv({ STARKPAD_SUPPLY_BPS: "250" }, () => assert.equal(F.supplyShareBps(), 100)); // capped at 1%
  await withEnv({ STARKPAD_SUPPLY_BPS: "0.5%" }, () => assert.equal(F.supplyShareBps(), 50)); // malformed: the default, never 0
  await withEnv({ STARKPAD_FEE_BPS: "0" }, () => { assert.equal(F.supplyShareBps(), 50); assert.equal(F.swapFeeBps(), 0); }); // fee switch off: the supply share stays
  await withEnv({ STARKPAD_FEE_BPS: "20" }, () => { assert.equal(F.supplyShareBps(), 50); assert.equal(F.feeConfig().bps, 20); });
  await withEnv({ STARKPAD_FEE_RECIPIENT: "" }, () => assert.equal(F.supplyShareBps(), 0)); // never to a placeholder
});

// ── the rate ───────────────────────────────────────────────────────────────────────────────────
test("swap fee = STARKPAD_SWAP_FEE_BPS (100, owner 2026-12-08); the other chains keep APP_SWAP_FEE_BPS (30)", async () => {
  assert.equal(AF.APP_SWAP_FEE_BPS, 30);
  assert.equal(F.swapFeeBps(), F.STARKPAD_SWAP_FEE_BPS);
  assert.equal(F.STARKPAD_SWAP_FEE_BPS, 100);
  assert.equal(F.appSwapFee().bps, 100);
  assert.ok(E.sameAddress(F.appSwapFee().starknet, FEE));
  assert.equal(F.feeConfig().bps, 100); // bridges: unchanged (the launch's share of supply is STARKPAD_SUPPLY_BPS since 2026-10-29)
  assert.equal(F.STARKPAD_FEE_BPS, 100);
  // the operator's switch still works: 0 = off everywhere, a lower setting caps the swap fee too
  await withEnv({ STARKPAD_FEE_BPS: "0" }, () => { assert.equal(F.swapFeeBps(), 0); assert.equal(F.appSwapFee().starknet, ""); });
  await withEnv({ STARKPAD_FEE_BPS: "20" }, () => assert.equal(F.swapFeeBps(), 20));
  await withEnv({ STARKPAD_FEE_RECIPIENT: "" }, () => assert.equal(F.swapFeeBps(), 0));
  // STARKPAD_SWAP_FEE_BPS: 0-100 whole bps; malformed or unset is 1%, never above 1%, never above STARKPAD_FEE_BPS
  await withEnv({ STARKPAD_SWAP_FEE_BPS: "30" }, () => assert.equal(F.swapFeeBps(), 30));
  await withEnv({ STARKPAD_SWAP_FEE_BPS: "0" }, () => assert.equal(F.swapFeeBps(), 0));
  await withEnv({ STARKPAD_SWAP_FEE_BPS: "500" }, () => assert.equal(F.swapFeeBps(), 100));
  await withEnv({ STARKPAD_SWAP_FEE_BPS: "1.5" }, () => assert.equal(F.swapFeeBps(), 100));
  await withEnv({ STARKPAD_SWAP_FEE_BPS: "80", STARKPAD_FEE_BPS: "20" }, () => assert.equal(F.swapFeeBps(), 20));
  // the global app fee no longer sets the Starknet rate
  await withEnv({ APP_FEE_BPS: "10" }, () => assert.equal(F.swapFeeBps(), 100));
});

test("bundle fee: exactly appFeeOf(sum of legs); dust, fee off or the fee wallet paying itself: no fee (no call)", async () => {
  const legs = 3n * 10n ** 19n + 7n;
  const f = F.bundleAppFee(legs, TAKER);
  assert.equal(f.amount, AF.appFeeOf(legs, 100));
  assert.equal(f.bps, 100);
  assert.ok(E.sameAddress(f.to, FEE));
  assert.equal(F.bundleAppFee(33n, TAKER), null); // 33 * 100 / 10000 = 0
  assert.equal(F.bundleAppFee(100n, TAKER).amount, 1n);
  assert.equal(F.bundleAppFee(legs, FEE), null);
  await withEnv({ STARKPAD_FEE_BPS: "0" }, () => assert.equal(F.bundleAppFee(legs, TAKER), null));
});

// ── curve trades: no app fee (the pad takes its fee in contract) ──────────────────────────────
test("a curve-pad trade adds no app fee: approve + buy_exact_in only, nothing to the fee wallet", async () => {
  const p = await CV.planCurveTrade({ taker: TAKER, token: CURVE_TOKEN, side: "buy", amount: "100", slippageBps: 200 });
  assert.deepEqual(p.calls.map((c) => c.entry_point), ["approve", "buy_exact_in"]);
  assert.equal(transfersTo(p.calls, FEE).length, 0);
  assert.equal(p.sim.simulated, false);
});

// ── curve bundles: 1% on top ─────────────────────────────────────────────────────────────────
const fakeCurve = () => ({
  pad: CP.CURVE.pad,
  launch: { protocolFeeBps: 100, creatorFeeBps: 30, launchFeeBps: 0, launchFeeWindow: 0, createdAt: NOW - 3600, allowlistWindow: 0, maxBuyTokens: "0", maxBuyWindow: 0 },
  curve: { virtualTokenReserves: String(curve0.virtualTokenReserves), virtualQuoteReserves: String(curve0.virtualQuoteReserves), realTokenReserves: String(curve0.realTokenReserves), realQuoteReserves: String(curve0.realQuoteReserves), complete: false, migrated: false },
});
const wallets = (n, strk) => Array.from({ length: n }, (_, i) => ({ to: "0x00" + (i + 1).toString(16).padStart(62, "e"), strk }));

test("curve bundle: one extra STRK transfer of exactly appFeeOf(sum of legs) to the fee wallet, on top of the legs", async () => {
  const entries = wallets(3, 10n ** 19n).concat([{ to: "0x00" + "f".repeat(62), strk: 12_345_678_901_234_567n }]);
  const sum = entries.reduce((a, e) => a + e.strk, 0n);
  const p = await CV._test.planCurveBundle(TAKER, CURVE_TOKEN, fakeCurve(), entries, 0, 300);
  assert.deepEqual(p.calls.map((c) => c.entry_point), ["approve", "buy_exact_in_bundle", "transfer"]);
  // the pad is approved for exactly the legs; the fee is a separate transfer, never taken from a leg
  assert.equal(amountOf({ calldata: p.calls[0].calldata }), sum);
  const fee = transfersTo(p.calls, FEE);
  assert.equal(fee.length, 1);
  assert.ok(E.sameAddress(fee[0].contract_address, CP.CURVE.quote));
  assert.equal(amountOf(fee[0]), AF.appFeeOf(sum, F.STARKPAD_SWAP_FEE_BPS));
  assert.equal(p.appFee.on, "top");
  assert.equal(BigInt(p.appFee.amount), AF.appFeeOf(sum, 100));
  assert.equal(BigInt(p.cost), AF.withAppFeeOnTop(sum, 100)); // what the payer's wallet must hold (gas aside)
  assert.equal(BigInt(p.spend), sum);
});

test("curve bundle with the fee off: no fee call at all", async () => {
  await withEnv({ STARKPAD_FEE_BPS: "0" }, async () => {
    const p = await CV._test.planCurveBundle(TAKER, CURVE_TOKEN, fakeCurve(), wallets(2, 10n ** 19n), 0, 300);
    assert.deepEqual(p.calls.map((c) => c.entry_point), ["approve", "buy_exact_in_bundle"]);
    assert.equal(p.appFee, null);
    assert.equal(p.cost, p.spend);
  });
});

// ── the swap planner ───────────────────────────────────────────────────────────────────────────
const plan = (buy, amount, opts = {}) => SW.planSwap({ taker: TAKER, sell: STRK, buy, amount, slippageBps: 100, quoteOnly: true }, { only: "ekubo", ...opts });

test("planSwap: 1% of the input to the fee wallet, the pool prices the rest, min-out from the post-fee quote", async () => {
  const p = await plan(PLAIN, "100");
  const amountIn = 100n * 10n ** 18n;
  const fee = AF.appFeeOf(amountIn, F.STARKPAD_SWAP_FEE_BPS);
  assert.equal(p.route, "ekubo");
  assert.deepEqual(p.platformFee, { bps: 100, on: "input", amount: String(fee), kind: "app" });
  const f = transfersTo(p.calls, FEE);
  assert.equal(f.length, 1);
  assert.equal(amountOf(f[0]), fee);
  const toRouter = p.calls.find((c) => c.entry_point === "transfer" && E.sameAddress(c.calldata[0], C.EKUBO.router));
  assert.equal(amountOf(toRouter), amountIn - fee); // fee + swap = exactly the input: never more than the user typed
  assert.equal(BigInt(p.buy.expected), 2n * (amountIn - fee));
  assert.equal(BigInt(p.buy.minimum), SW.minOut(2n * (amountIn - fee), 100));
  assert.equal(p.onchainPlatformBps ?? null, null);
});

test("planSwap: a token with an on-chain platform fee now pays the app fee ON TOP (no more zeroing), and shows both", { skip: !V6 && "fee locker not configured" }, async () => {
  const s = await F.swapFeeFor([STRK, ONCHAIN]);
  assert.equal(s.bps, 100);
  assert.equal(s.onchainBps, 100);
  const p = await plan(ONCHAIN, "100");
  assert.equal(p.platformFee.bps, 100);
  assert.equal(p.platformFee.kind, "app");
  assert.equal(p.onchainPlatformBps, 100);
  assert.equal(amountOf(transfersTo(p.calls, FEE)[0]), AF.appFeeOf(100n * 10n ** 18n, 100));
});

test("planSwap: a dust trade whose fee rounds to 0 adds no fee call (and never reverts for it)", async () => {
  const p = await plan(PLAIN, "0.000000000000000033"); // 33 wei: 33 * 100 / 10000 = 0
  assert.equal(transfersTo(p.calls, FEE).length, 0);
  assert.equal(p.platformFee.amount, "0");
  const toRouter = p.calls.find((c) => c.entry_point === "transfer" && E.sameAddress(c.calldata[0], C.EKUBO.router));
  assert.equal(amountOf(toRouter), 33n);
});

test("planSwap: the fee switch off (STARKPAD_FEE_BPS=0) means no app fee at all", async () => {
  await withEnv({ STARKPAD_FEE_BPS: "0" }, async () => {
    const p = await plan(PLAIN, "100");
    assert.equal(p.platformFee, null);
    assert.equal(transfersTo(p.calls, FEE).length, 0);
  });
});

test("bridge: the arrival swap keeps the bridge rate (100 bps, kind bridge), also on an on-chain-fee token; bridge-out stays fee-free in planSwap", async () => {
  const amountIn = 100n * 10n ** 18n;
  const p = await plan(PLAIN, "100", { bridgeFee: true });
  assert.deepEqual(p.platformFee, { bps: 100, on: "input", amount: String(amountIn / 100n), kind: "bridge" });
  assert.equal(amountOf(transfersTo(p.calls, FEE)[0]), amountIn / 100n);
  if (V6) {
    const q = await plan(ONCHAIN, "100", { bridgeFee: true });
    assert.equal(q.platformFee.bps, 100);
  }
  const out = await plan(PLAIN, "100", { noFee: true, bridgeFee: true });
  assert.equal(out.platformFee, null);
  assert.equal(transfersTo(out.calls, FEE).length, 0);
  // the HTTP route maps only `purpose: "bridge-in"` to the bridge rate (it can raise, never lower)
  const route = fs.readFileSync(ROOT + "app/api/starknet/swap/route.ts", "utf8");
  assert.match(route, /purpose === "bridge-in"/);
  assert.match(fs.readFileSync(ROOT + "components/starknet/bridgeInEngine.ts", "utf8"), /"\/api\/starknet\/swap", \{[^}]*purpose: "bridge-in"/);
});

test("AVNU at 100 bps: the integrator fee asked is 0x64 to the fee wallet, its calls must carry exactly that, an input cut reads as input", async () => {
  const amount = 100n * 10n ** 18n;
  const AVNU = (await import("../lib/starknet/avnu.ts")).AVNU_EXCHANGE;
  const seen = [];
  let feeInCall = "0x64";
  httpHook = async (url) => {
    if (url.includes("/swap/v3/quotes")) { seen.push(new URL(url).searchParams); return json([{ quoteId: "q1", buyAmount: String(2n * (amount - amount * 100n / 10_000n)), fee: { integratorFees: String(amount * 100n / 10_000n) } }]); }
    if (url.includes("/swap/v3/build")) return json({ calls: [
      { contractAddress: STRK, entrypoint: "approve", calldata: [AVNU, ...u(amount)] },
      { contractAddress: AVNU, entrypoint: "multi_route_swap", calldata: [STRK, ...u(amount), PLAIN, ...u(1), ...u(1), TAKER, feeInCall, FEE, "0x0", "0x0"] },
    ] });
    return null;
  };
  try {
    const fee = F.appSwapFee();
    const a = await SW.avnuCalls(TAKER, STRK, PLAIN, amount, fee);
    assert.equal(seen[0].get("integratorFees"), "0x64");
    assert.ok(E.sameAddress(seen[0].get("integratorFeeRecipient"), FEE));
    assert.equal(a.feeOn, "input");
    assert.equal(a.feeRaw, AF.appFeeOf(amount, 100));
    // the minimum is ours, from the (post-fee) fill: felts 6-7 replaced
    const m = SW.withAvnuMinimum(a.calls, 12345n);
    assert.equal(BigInt(m[1].calldata[6]), 12345n);
    // calls carrying any other rate (the old 0.3%, 0x1e) are refused, never passed on
    feeInCall = "0x1e";
    assert.equal(await SW.avnuCalls(TAKER, STRK, PLAIN, amount, fee), null);
  } finally {
    httpHook = null;
  }
});

test("UI: SwapBox shows App fee, On-chain token fee and Pool fee as separate lines; no 'STARKPad fee' swap line", () => {
  const sb = fs.readFileSync(ROOT + "components/starknet/SwapBox.tsx", "utf8");
  // (the fee lines are parts of the shared TradeSummary breakdown, from the quote's own numbers)
  assert.match(sb, /from "@\/components\/TradeSummary"/);
  assert.match(sb, /"App fee", bps: plan\.platformFee\.bps/);
  assert.match(sb, /label: "On-chain token fee"/);
  assert.match(sb, /label: "Pool fee"/);
  assert.match(sb, /fees=\{fees\}/);
  assert.doesNotMatch(sb, />STARKPad fee</);
  const bb = fs.readFileSync(ROOT + "components/starknet/curve/BulkBuy.tsx", "utf8");
  // the bundle's app fee is the Starknet swap rate, in the TradeSummary fee parts
  assert.match(bb, /label: "App fee", bps: appFee\.bps/);
  // fees V2 (diff E): on the curve the launch-bundle rate, after graduation the swap rate (0 on tokens with an on-chain
  // fee when the schedule says so); flag OFF both resolve to SN_SWAP_FEE_BPS (lib/starknet/constants.ts)
  assert.match(bb, /const appFee = \{ bps: onCurve \? SN_LAUNCH_BUNDLE_FEE_BPS : !STARKPAD_FEES\.swapOnOnchainFeeTokens && \(page\.data\?\.onchainFee\?\.platformBps \?\? 0\) > 0 \? 0 : SN_SWAP_FEE_BPS \}/);
  assert.match(bb, /fees=\{fees\}/);
  assert.doesNotMatch(bb, /STARKPad fee 1%/);
  for (const f of ["components/starknet/SwapBox.tsx", "components/starknet/curve/BulkBuy.tsx", "components/starknet/curve/CurveLaunch.tsx", "components/starknet/LaunchForm.tsx"]) {
    const s = fs.readFileSync(ROOT + f, "utf8");
    assert.doesNotMatch(s, /[–—]/, `${f}: no en/em dashes in UI copy`);
  }
});
