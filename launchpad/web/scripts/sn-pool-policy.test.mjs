// Per-token pool policy (owner 2026-12-10, lib/starknet/poolPolicy.{json,ts} + lib/server/starknet/poolPolicy.ts): a
// token pinned to one Ekubo pool trades through that pool ONLY on STARKPad (buy, sell, pay with another token, orders,
// bundles), never through an aggregator for its leg; a pinned pool that is missing or empty on chain changes nothing (and
// says so in the log); a pinned pool that can't be quoted is said plainly (503, the box retries), never routed around.
// With no policy (`onlyPool: null`, shipped) every route is exactly as before, and an ordinary index-listed pool with
// real liquidity is routed when it is the best fill. The chain, Ekubo's index and AVNU are mocked: nothing leaves the
// process, nothing is signed or sent.
//
// The planner itself (lib/server/starknet/swap.ts, router.ts) is HELD: its tests run where the pool-policy patch is
// applied (scratchpad fix/patch_pool_policy_*.py; fix/run_pool_policy_tests.sh runs them on a patched copy of each tree)
// and are skipped, with the reason, where it is not.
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
const read = (p) => fs.readFileSync(ROOT + p, "utf8");
const PATCHED = read("lib/server/starknet/swap.ts").includes("[pool-policy]");
const ROUTER_PATCHED = read("lib/server/starknet/router.ts").includes("[pool-policy]");
const HELD = !PATCHED && "held swap.ts without the pool-policy patch (fix/patch_pool_policy_*.py)";
const FEE = "0x0" + "5".repeat(63);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-pool-policy-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: FEE, STARKPAD_ROUTER: "" });
for (const k of ["STARKPAD_POOL_POLICY_TEST_JSON", "STARKPAD_FEE_BPS", "VERCEL"]) delete process.env[k];
process.chdir(TMP);

const { hash } = await import("starknet");
const C = await import("../lib/starknet/constants.ts");
const E = await import("../lib/starknet/encode.ts");
const PP = await import("../lib/starknet/poolPolicy.ts");
const SP = await import("../lib/server/starknet/poolPolicy.ts");
const SW = await import("../lib/server/starknet/swap.ts");
const M = await import("../lib/server/starknet/market.ts");
const { isTransientQuoteError } = await import("../lib/server/starknet/swapRescue.ts");
const { isTransientQuoteMessage } = await import("../lib/starknet/quoteRetry.ts");

const STRK = C.STRK.address, USDC = C.USDC.address;
const PIN = "0x00" + "a1".repeat(31); // sorts below STRK and USDC: token0 of its pools
const TAKER = "0x00" + "d4".repeat(31);
const ONE = 1n << 128n;
const FEE1 = 3402823669209384634633746074317682114n; // Ekubo's 1%
const OLD_EXT = BigInt(SW.LAUNCHY_POOL_SHAPES[0].extension);
// the owner's new pool: plain Ekubo, 1%, tick spacing 200, no extension
const POLICY = { token: PIN, onlyPool: { quote: STRK, fee: 1, tickSpacing: 200, extension: "0x0" } };
const NEWKEY = { token0: PIN, token1: STRK, fee: FEE1, tickSpacing: 200, extension: "0x0" };
const setPolicy = (cfg) => { if (cfg === null) delete process.env.STARKPAD_POOL_POLICY_TEST_JSON; else process.env.STARKPAD_POOL_POLICY_TEST_JSON = JSON.stringify(cfg); };

// ── the mocked chain: quotes per pool ─────────────────────────────────────────────────────────────
// rate = output per input unit. The old 1% pool quotes BEST by default: any route that is not pinned would take it.
const RATES = { old: 10n, newPool: 2n, hub: 3n };
let failNew = false; // the pinned pool's quote: the node can't be reached
const isPin = (a) => BigInt(a) === BigInt(PIN);
function rateOf(k) {
  const [t0, t1, fee, ts, ext] = k.map((x) => BigInt(x));
  if (isPin(t0) || isPin(t1)) {
    const other = isPin(t0) ? t1 : t0;
    if (other !== BigInt(STRK)) return 0n; // the token trades against STRK only
    if (fee === FEE1 && ts === 200n && ext === 0n) return failNew ? "fail" : RATES.newPool;
    if (ext === OLD_EXT) return RATES.old;
    return 0n; // every other shape: no liquidity
  }
  if (ext === OLD_EXT) return 0n; // the old pool's shape exists for the token only
  if ([t0, t1].includes(BigInt(C.ETH.address))) return 1n; // a hop through ETH never beats the direct hub pool
  return RATES.hub;
}
const SEL = new Map(["decimals", "symbol", "name", "quote_swap", "quote_multihop_swap", "balance_of", "get_pool_price"].map((n) => [BigInt(hash.getSelectorFromName(n)), n]));
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
let urls = [];
let indexPools = {}; // "t0:t1" -> Ekubo index topPools
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const body = init?.body && /^\s*\{/.test(String(init.body)) ? JSON.parse(init.body) : null;
  if (!body?.jsonrpc) {
    urls.push(u);
    const m = /prod-api\.ekubo\.org\/pair\/\d+\/(0x[0-9a-f]+)\/(0x[0-9a-f]+)\/pools/.exec(u);
    if (m) return json({ topPools: indexPools[`${BigInt(m[1])}:${BigInt(m[2])}`] ?? [] });
    return json({ error: "offline" }, 404); // AVNU, Ekubo's quoter, price feeds: no answer
  }
  const ok = (result) => json({ jsonrpc: "2.0", id: body.id, result });
  const err = (code, message) => json({ jsonrpc: "2.0", id: body.id, error: { code, message } });
  if (body.method === "starknet_getNonce" || body.method === "starknet_getClassHashAt") return err(20, "Contract not found");
  if (body.method !== "starknet_call") return err(40, "unsupported");
  const r = body.params.request, cd = r.calldata, name = SEL.get(BigInt(r.entry_point_selector));
  if (name === "decimals") return ok(["0x12"]);
  if (name === "symbol") return ok([E.hexFelt(BigInt("0x" + Buffer.from(isPin(r.contract_address) ? "PIN" : "TOK").toString("hex")))]);
  if (name === "name") return ok(["0x4d656d65"]);
  if (name === "quote_swap") {
    const rate = rateOf(cd.slice(0, 5));
    if (rate === "fail") throw new TypeError("fetch failed");
    if (!rate) return err(40, "Contract error");
    const amt = BigInt(cd[cd.length - 2]), tokenIn = BigInt(cd[cd.length - 3]);
    return ok(tokenIn === BigInt(cd[0]) ? [E.hexFelt(amt), "0x0", E.hexFelt(rate * amt), "0x1"] : [E.hexFelt(rate * amt), "0x1", E.hexFelt(amt), "0x0"]);
  }
  if (name === "quote_multihop_swap") {
    const n = Number(BigInt(cd[0]));
    let amt = BigInt(cd[cd.length - 2]);
    const out = ["0x" + n.toString(16)];
    for (let i = 0; i < n; i++) {
      const rate = rateOf(cd.slice(1 + i * 8, 6 + i * 8));
      if (rate === "fail") throw new TypeError("fetch failed");
      if (!rate) return err(40, "Contract error");
      const next = rate * amt;
      out.push(E.hexFelt(amt), "0x0", E.hexFelt(next), "0x1");
      amt = next;
    }
    return ok(out);
  }
  return err(40, "Contract error");
};
// the swap's pools, decoded from its calls (single-pool swap or multihop route nodes)
function poolsOf(calls) {
  const out = [];
  for (const c of calls) {
    if (c.entry_point === "swap") out.push(c.calldata.slice(0, 5).map((x) => BigInt(x)));
    if (c.entry_point === "multihop_swap") { const n = Number(BigInt(c.calldata[0])); for (let i = 0; i < n; i++) out.push(c.calldata.slice(1 + i * 8, 6 + i * 8).map((x) => BigInt(x))); }
  }
  return out;
}
const touchesPin = (k) => isPin(k[0]) || isPin(k[1]);
const isNew = (k) => touchesPin(k) && k[2] === FEE1 && k[3] === 200n && k[4] === 0n;
const isOld = (k) => touchesPin(k) && k[4] === OLD_EXT;
const AGGREGATOR = /avnu\.fi|prod-api-quoter\.ekubo\.org|fibrous/i;
// an aggregator asked about the pinned token (STRK's own USD price feed may still ask one: that is no route of the token)
const askedForPin = () => urls.filter((u) => AGGREGATOR.test(u) && /a1a1a1a1a1a1a1a1/i.test(u));
// the policy's on-chain check, without the chain: live (sqrt > 0, $50k of STRK on the quote side) unless told otherwise
let verdict = "live";
let reads = 0;
const testReads = {
  price: async () => { reads++; if (verdict === "down") throw new TypeError("fetch failed"); return verdict === "missing" ? ["0x0", "0x0"] : [E.hexFelt(ONE / 100n), "0x0"]; },
  drain: async () => (verdict === "empty" ? 0n : 10n ** 24n),
  quoteUsd: async () => 0.05,
  decimals: async () => 18,
};
const quote = (sell, buy, amount = "100", extra = {}) => SW.planSwap({ taker: TAKER, sell, buy, amount, slippageBps: 100, quoteOnly: true, ...extra });
const fresh = (cfg, v = "live") => { setPolicy(cfg); verdict = v; reads = 0; SP.__policyTestReads(testReads); urls = []; failNew = false; };
const logs = [];
for (const lvl of ["warn", "error", "log"]) { const orig = console[lvl]; console[lvl] = (...a) => { if (String(a[0]).startsWith("[pool-policy]")) logs.push([lvl, a.join(" ")]); else orig(...a); }; }

// ── the config ────────────────────────────────────────────────────────────────────────────────────
test("config: shipped with no policy; fee as a percent or raw; tokens sorted; a malformed entry never pins", () => {
  assert.deepEqual(PP.policies(), [], "lib/starknet/poolPolicy.json ships onlyPool: null");
  assert.equal(PP.configuredPolicy("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"), null);
  assert.equal(PP.policyFee(1), FEE1);
  assert.equal(PP.policyFee("1%"), FEE1);
  assert.equal(PP.policyFee("0.3"), 1020847100762815390390123822295304634n);
  assert.equal(PP.policyFee(String(FEE1)), FEE1, "Ekubo's raw fee as it is");
  for (const bad of [0, "", "abc", 100, -1, "1.0000001", String(ONE)]) assert.equal(PP.policyFee(bad), null, String(bad));
  const p = PP.parsePolicy({ token: STRK, onlyPool: { quote: PIN, fee: "1", tickSpacing: 200 } });
  assert.equal(p.key.token0, E.snAddress(PIN), "Ekubo's key order whatever the config's");
  assert.equal(p.id, `${E.snAddress(PIN)}:${E.snAddress(STRK)}:${FEE1}:200:0`, "market.ts's pool id form");
  for (const bad of [{ token: PIN, onlyPool: null }, { token: PIN, onlyPool: { quote: PIN, fee: 1, tickSpacing: 200 } }, { token: PIN, onlyPool: { quote: STRK, fee: 1, tickSpacing: 0 } }, { token: PIN, onlyPool: { quote: STRK, fee: 1, tickSpacing: 200, extension: "zz" } }, { token: "nope", onlyPool: { quote: STRK, fee: 1, tickSpacing: 200 } }])
    assert.equal(PP.parsePolicy(bad), null, JSON.stringify(bad));
  assert.equal(PP.policies([POLICY, { ...POLICY, onlyPool: { ...POLICY.onlyPool, tickSpacing: 9 } }]).length, 1, "one policy per token: the first");
  const pol = PP.parsePolicy(POLICY);
  const OLD = { token0: PIN, token1: STRK, fee: FEE1, tickSpacing: 20000, extension: SW.LAUNCHY_POOL_SHAPES[0].extension };
  const HUB = { token0: USDC, token1: STRK, fee: 1n, tickSpacing: 2, extension: "0x0" };
  assert.equal(PP.pathHonours([HUB, NEWKEY], [pol]), true);
  assert.equal(PP.pathHonours([HUB, OLD], [pol]), false, "the old pool in any hop breaks the rule");
  assert.equal(PP.pathHonours([OLD], []), true);
  // production never reads the test override
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try { setPolicy(POLICY); assert.deepEqual(PP.policies(), []); } finally { process.env.NODE_ENV = env; if (env === undefined) delete process.env.NODE_ENV; setPolicy(null); }
});

// ── the on-chain check ────────────────────────────────────────────────────────────────────────────
test("sanity check: applied only when the pool exists on Ekubo's core with liquidity over the floor; checked once for many requests", async () => {
  fresh(null);
  assert.equal(await SP.activePolicy(PIN), null);
  assert.equal(reads, 0, "no policy, no read");
  fresh(POLICY, "live");
  const all = await Promise.all(Array.from({ length: 50 }, () => SP.activePolicy(PIN)));
  assert.ok(all.every((p) => p?.id === PP.parsePolicy(POLICY).id));
  assert.equal(reads, 1, "50 requests, one check (bounded: once a minute per pinned token after that)");
  assert.ok(logs.some(([l, m]) => l === "log" && /pinned to pool/.test(m)));
  // missing or empty: today's behaviour, and the log says why
  for (const [v, why] of [["missing", /no such pool on Ekubo core/], ["empty", /liquidity under the floor/]]) {
    fresh(POLICY, v);
    logs.length = 0;
    assert.equal(await SP.activePolicy(PIN), null, v);
    assert.ok(logs.some(([l, m]) => l === "warn" && /not live yet/.test(m) && why.test(m)), `${v} logged: ${JSON.stringify(logs)}`);
    assert.equal(await SP.swapPolicy(STRK, PIN), null);
  }
  assert.equal(SP.POLICY_MIN_QUOTE_USD, 50);
});

test("a live policy survives a failed read (never back to the old pool on an RPC hiccup); a read of an empty pool switches it off, loudly", async () => {
  fresh(POLICY, "live");
  assert.ok(await SP.activePolicy(PIN));
  const realNow = Date.now;
  try {
    let skew = 61_000;
    Date.now = () => realNow() + skew;
    verdict = "down";
    await SP.activePolicy(PIN);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(await SP.activePolicy(PIN), "still pinned after a failed read");
    skew = 125_000;
    verdict = "empty";
    logs.length = 0;
    await SP.activePolicy(PIN);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await SP.activePolicy(PIN), null);
    assert.ok(logs.some(([l, m]) => l === "error" && /read EMPTY/.test(m)));
  } finally { Date.now = realNow; }
});

// ── routes (the policy module; no held file needed) ───────────────────────────────────────────────
test("policyRoute: the pinned pool only, hub hops for another payer; never the old pool; reads that fail throw (no fallback)", async () => {
  fresh(POLICY);
  const pins = await SP.swapPolicy(USDC, PIN);
  const buy = await SP.policyRoute(pins, STRK, PIN, 10n ** 20n);
  assert.equal(buy.path.length, 1);
  const k = buy.path[0];
  assert.ok(isNew([k.token0, k.token1, k.fee, k.tickSpacing, k.extension].map((x) => BigInt(x))));
  assert.equal(buy.out, 2n * 10n ** 20n);
  const sell = await SP.policyRoute(pins, PIN, STRK, 10n ** 20n);
  assert.equal(sell.out, 2n * 10n ** 20n);
  const usdc = await SP.policyRoute(pins, USDC, PIN, 10n ** 6n);
  assert.equal(usdc.path.length, 2, "USDC -> STRK on Ekubo, then the pinned pool");
  assert.ok(PP.pathHonours(usdc.path, pins));
  assert.equal(usdc.out, 3n * 2n * 10n ** 6n);
  assert.deepEqual(askedForPin(), [], "no aggregator asked");
  failNew = true;
  await assert.rejects(SP.policyRoute(pins, STRK, PIN, 10n ** 20n));
  failNew = false;
  // the bridge planner's estimate: pinned = the pinned route's output, never AVNU; unpinned = null (AVNU as before)
  assert.deepEqual(await SP.policyQuoteOut(STRK, PIN, 10n ** 20n), { out: 2n * 10n ** 20n, venue: "Ekubo" });
  failNew = true;
  assert.deepEqual(await SP.policyQuoteOut(STRK, PIN, 10n ** 20n), { out: 0n, venue: "Ekubo" });
  failNew = false;
  assert.equal(await SP.policyQuoteOut(STRK, USDC, 10n ** 20n), null);
});

test("price: the market's pool for a pinned token is the pinned pool once it is live (routing + price reads)", async () => {
  fresh(POLICY, "live");
  const tp = await M.tokenPool(PIN);
  assert.ok(E.sameAddress(tp.quote, STRK));
  assert.equal(PP.policyPoolId(tp.pool), PP.parsePolicy(POLICY).id);
  // (the market read's price pool: lib/starknet/poolSet.ts pricePool with `pinned` = the live policy's pool id,
  // scripts/sn-pool-set.test.mjs; an empty / missing pinned pool is never live: the sanity-check test above)
});

// ── the planner (held swap.ts, patched) ───────────────────────────────────────────────────────────
test("no policy: routing as today (the old pool when it fills best); an ordinary index-listed pool is routed when it is the best fill", async () => {
  fresh(null);
  indexPools = { [`${BigInt(PIN)}:${BigInt(STRK)}`]: [
    { fee: String(FEE1), tick_spacing: 20000, core_address: C.EKUBO.core, extension: SW.LAUNCHY_POOL_SHAPES[0].extension },
    { fee: String(FEE1), tick_spacing: 200, core_address: C.EKUBO.core, extension: "0x0" },
  ] };
  const today = await quote(STRK, PIN);
  assert.equal(today.route, "ekubo");
  assert.ok(poolsOf(today.calls).some(isOld), "the old pool fills best: today's route");
  assert.ok(askedForPin().some((u) => /avnu\.fi/.test(u)), "AVNU is asked as today");
  // the new ordinary pool, listed by Ekubo's index, with the better fill: routed through it (no extension needed)
  RATES.newPool = 12n;
  try {
    const p = await quote(STRK, PIN);
    assert.ok(poolsOf(p.calls).every(isNew), JSON.stringify(poolsOf(p.calls).map((k) => k.map(String))));
  } finally { RATES.newPool = 2n; indexPools = {}; }
});

test("policy set: buy, sell, pay with USDC and an order-sized plan all go through the pinned pool only; no aggregator, no split", { skip: HELD }, async () => {
  fresh(POLICY, "live");
  // index lists both pools, and the old one fills 5x better: it must still never be used
  indexPools = { [`${BigInt(PIN)}:${BigInt(STRK)}`]: [{ fee: String(FEE1), tick_spacing: 20000, core_address: C.EKUBO.core, extension: SW.LAUNCHY_POOL_SHAPES[0].extension }] };
  try {
    const cases = {
      buy: await quote(STRK, PIN),
      sell: await quote(PIN, STRK, "1000"),
      usdc: await quote(USDC, PIN, "5"),
      sellToUsdc: await quote(PIN, USDC, "1000"),
      // a TP/SL / limit order and a bundle leg post the same request with their own slippage, not quote-only
      order: await SW.planSwap({ taker: TAKER, sell: PIN, buy: STRK, amount: "250", slippageBps: 300 }),
    };
    for (const [k, p] of Object.entries(cases)) {
      assert.equal(p.route, "ekubo", k);
      const pools = poolsOf(p.calls);
      assert.ok(pools.length >= 1, k);
      assert.ok(!pools.some(isOld), `${k}: the old pool is never in the route`);
      assert.ok(pools.filter(touchesPin).every(isNew), `${k}: every hop touching the token is the pinned pool`);
      assert.ok(pools.some(isNew), k);
    }
    assert.equal(poolsOf(cases.usdc.calls).length, 2, "USDC -> STRK -> the pinned pool, one multihop swap");
    assert.deepEqual(askedForPin(), [], "no aggregator asked for the token's leg");
  } finally { indexPools = {}; }
});

test("policy set but the pinned pool can't be quoted: a plain 503 the box retries, never another pool; empty / missing pool: today's route", { skip: HELD }, async () => {
  fresh(POLICY, "live");
  assert.ok(await SP.activePolicy(PIN));
  failNew = true;
  const e = await quote(STRK, PIN).then(() => null, (x) => x);
  failNew = false;
  assert.ok(e, "no plan through another pool");
  assert.equal(e.status, 503);
  assert.match(e.message, /couldn't reach Starknet/);
  assert.ok(isTransientQuoteError(e), "the API plans once more");
  assert.ok(isTransientQuoteMessage(e.message), "the swap box retries");
  assert.deepEqual(askedForPin(), []);
  // a pinned pool that is missing or empty on chain: the policy is not applied, routing exactly as today
  for (const v of ["missing", "empty"]) {
    fresh(POLICY, v);
    const p = await quote(STRK, PIN);
    assert.ok(poolsOf(p.calls).some(isOld), `${v}: today's route`);
  }
});

test("wiring: the patch's hooks in the planner; bundles and the bridge estimate honour the pin", () => {
  const cv = read("lib/server/starknet/curve.ts");
  assert.match(cv, /const pin = await activePolicy\(token\)\.catch\(\(\) => null\);/, "Ekubo bundles: the pinned pool");
  assert.match(cv, /const key: PoolKey \| null = pin \? pin\.key :/);
  if (PATCHED) {
    const sw = read("lib/server/starknet/swap.ts");
    assert.match(sw, /const router = opts\.only \|\| pinned \? null : starkpadRouter\(\);/);
    assert.match(sw, /pinned \? Promise\.resolve\(null\) : boxed\(avnuCalls\(/);
    assert.match(sw, /opts\.only === "avnu" \|\| pinned \? Promise\.resolve\(null\) : boxed\(ekuboRouted\(/);
    assert.match(sw, /if \(pinned\) return policyRoute\(pinned, sellA, buyA, ekIn\);/);
  }
  if (ROUTER_PATCHED) assert.match(read("lib/server/starknet/router.ts"), /const pin = await policyQuoteOut\(sell, buy, amountRaw\);\n  if \(pin\) return \{ out: pin\.out \};/);
  // the policy module never names another launchpad
  assert.doesNotMatch(read("lib/server/starknet/poolPolicy.ts") + read("lib/starknet/poolPolicy.ts"), /launchy/i);
});
