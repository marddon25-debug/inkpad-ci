// A token's Ekubo pools on STARKPad (owner 2026-12-10, lib/starknet/poolSet.ts): the price rule (pinned pool, else the
// deepest, kept until another is 1.25x deeper), real vs dust pools, every landed trade on the tape once at its own pool's
// price, no dollar floor (the $0.49 STARKPAD/USDC sell of tx 0x435d4cc2... never reached the tape), dust never moves the
// price or draws a candle, extra pools cost no extra chain reads, and the token page's Pools list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");
const PS = await import("../lib/starknet/poolSet.ts");

const P = (id, liquidityUsd) => ({ id, liquidityUsd });

test("price rule: the pinned pool always; else the deepest, the last one kept until another is 1.25x deeper", () => {
  const pools = [P("old", 40_000), P("new", 9_000), P("dust", 3)];
  assert.equal(PS.pricePool(pools), "old");
  assert.equal(PS.pricePool(pools, { pinned: "new" }), "new", "pinned wins however deep the others are");
  assert.equal(PS.pricePool(pools, { pinned: "gone" }), "old", "a pinned pool the read did not measure: the rule as before");
  // hysteresis: two pools of about the same depth never flip the price between them
  assert.equal(PS.pricePool([P("a", 10_000), P("b", 12_000)], { prev: "a" }), "a", "1.2x deeper: kept");
  assert.equal(PS.pricePool([P("a", 10_000), P("b", 12_600)], { prev: "a" }), "b", "1.26x deeper: switched");
  assert.equal(PS.pricePool([P("a", 10_000), P("b", 12_000)], { prev: "gone" }), "b");
  // a dust pool never sets the price unless it is the only one
  assert.equal(PS.pricePool([P("dust", 3), P("main", 50)]), "main");
  assert.equal(PS.pricePool([P("only", 0)]), "only");
  assert.equal(PS.pricePool([]), undefined);
});

test("real vs dust: >= $500 and >= 2% of the deepest; the price pool always real; liquidity = the real pools' together", () => {
  const pools = [P("old", 40_000), P("new", 9_000), P("side", 700), P("dust", 3)];
  // 2% of 40k = 800: side (700) is dust
  assert.deepEqual(PS.realPools(pools, "old"), ["old", "new"]);
  assert.deepEqual(PS.realPools(pools, "dust"), ["old", "new", "dust"], "the price pool is real even when thin");
  assert.equal(PS.totalLiquidity(pools, ["old", "new"]), 49_000);
  assert.deepEqual(PS.realPools([P("a", 600), P("b", 499)], "a"), ["a"], "$500 floor");
});

const MAIN = "main", DUST = "dust", SIDE = "side";
const f = (time, pool, priceUsd, valueUsd = 10, extra = {}) => ({ time, pool, priceUsd, valueUsd, ...extra });

test("tape: every pool's fills once at their own price, no dollar floor; a dust fill 3x off the price pool's goes", () => {
  const tr = [f(1, MAIN, 2.86e-5), f(2, MAIN, 2.9e-5), f(3, MAIN, 2.84e-5),
    f(4, DUST, 1.811e-5, 0.4856), // the missed sell: 0.63x, $0.49
    f(5, DUST, 2.9e-4, 0.2), // a mispriced dust fill: 10x
    f(6, SIDE, 9e-5, 50), // a REAL side pool: never judged
    f(7, MAIN, 2.87e-5)];
  assert.deepEqual(PS.tapeFills(tr, { price: MAIN, real: [MAIN, SIDE] }).map((x) => x.time), [1, 2, 3, 4, 6, 7]);
  // the old guard dropped the $0.49 sell ($1 floor, 1.5x band): the miss of 2026-12-10
  return import("../lib/starknet/chartMerge.ts").then((CM) => assert.ok(!CM.inBandWithMain(tr, MAIN).some((x) => x.time === 4)));
});

test("chart: real pools only, a side pool's fill at its own pool's after-trade price; dust never draws", () => {
  const tr = [f(1, MAIN, 1, 5, { priceAfterUsd: 1.01 }), f(2, SIDE, 1.2, 5, { poolAfterUsd: 1.1 }), f(3, DUST, 0.5, 5, { poolAfterUsd: 0.4 }), { time: 4, priceUsd: 1, valueUsd: 1 }];
  const c = PS.chartFills(tr, { price: MAIN, real: [MAIN, SIDE] });
  assert.deepEqual(c.map((x) => x.time), [1, 2, 4]);
  assert.equal(c[1].priceAfterUsd, 1.1, "the side pool's own price after the fill");
  assert.equal(tr[1].priceAfterUsd, undefined, "the input is never changed: the header never reads a side pool");
  assert.equal(PS.chartFills(tr, null), null, "pool set unknown: the caller's main-pool rule");
  assert.equal(PS.chartFills(tr, { price: MAIN }), null);
});

test("Pools list rows: deepest first, 24h volume from the book when it covers 24 h, else Ekubo's index figure, else '-'", () => {
  const now = 1_800_000_000;
  const rows = [
    { id: DUST, quote: "0xu", quoteSymbol: "USDC", feePct: 40, liquidityUsd: 3, indexVol24Usd: null, price: false, real: false },
    { id: MAIN, quote: "0xs", quoteSymbol: "STRK", feePct: 1, liquidityUsd: 40_000, indexVol24Usd: 999, price: true, real: true },
    { id: SIDE, quote: "0xs", quoteSymbol: "STRK", feePct: 1, liquidityUsd: null, indexVol24Usd: 12, price: false, real: false },
  ];
  const fills = [f(now - 100, MAIN, 1, 30), f(now - 50, MAIN, 1, 20), f(now - 10, DUST, 1, 0.49), f(now - 90_000, MAIN, 1, 1_000)];
  const covered = PS.poolRows(rows, fills, now, true);
  assert.deepEqual(covered.map((r) => r.id), [MAIN, DUST, SIDE], "deepest first, unread liquidity last");
  assert.deepEqual(covered.map((r) => r.vol24Usd), [50, 0.49, 0]);
  const partial = PS.poolRows(rows, fills, now, false);
  assert.deepEqual(partial.map((r) => r.vol24Usd), [999, null, 12]);
  assert.ok(!("indexVol24Usd" in partial[0]));
  assert.equal(PS.poolRows(Array.from({ length: 40 }, (_, i) => ({ ...rows[1], id: String(i), liquidityUsd: i })), [], now, true).length, PS.POOLS_MAX);
  assert.deepEqual(PS.poolSetOf(covered), { price: MAIN, real: [MAIN] });
  assert.equal(PS.poolSetOf([]), null);
});

test("the price-pool rule is wired: market read picks by pricePool (pinned = the live policy), sums real pools; header and live price never move on a side pool", () => {
  const mk = read("lib/server/starknet/market.ts");
  assert.match(mk, /pricePool\(all\.map\(\(p\) => \(\{ id: poolId\(p\.key\), liquidityUsd: p\.qTvlUsd \}\)\), \{ pinned: pol\?\.id, prev:/);
  assert.match(mk, /const pol = await activePolicy\(token\)\.catch\(\(\) => null\);/);
  assert.match(mk, /liquidityUsd: st \? st\.liquidityUsd : honestLiquidity/, "the 3 s fast path re-values every real pool too");
  assert.match(mk, /if \(\(pol\?\.id \?\? undefined\) !== c\.pinned\) c\.fullAt = 0;/, "a policy going live re-picks the price pool at once");
  // priceAfterUsd (header, live price) only from the price pool's leg; a side pool's goes to poolAfterUsd (candles)
  assert.match(mk, /const side0 = !r\.main && r\.afters\?\.get\(r\.pool\)/);
  const t = read("lib/server/terminal.ts");
  assert.match(t, /tapeFills\(tm\.trades, pset \?\? \{ price: tm\.poolId \}\)/);
  assert.match(t, /chartFills\(trades, pset\) \?\?/);
  assert.match(t, /mergeTxLegs\(inW\.map/, "buys/sells count each trade once (one row per tx + wallet + side)");
});

test("no extra pool costs a chain read per request: pool sets come from the stored snapshot, bounded caches", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /const snPoolSets = new LruMap<string, \{ at: number; v: PoolSet \| null \}>\(512\);/);
  assert.match(ix, /poolSetOf\(snapGet<TerminalData>\(id\)\?\.v\?\.pools\)/);
  const ch = read("lib/server/starknet/chart.ts");
  assert.match(ch, /const poolsMemo = new LruMap<string, string\[\]>\(2000\)/);
  const pp = read("lib/server/starknet/poolPolicy.ts");
  assert.match(pp, /const states = new LruMap<string, State>\(64\);/);
});

test("ingest + read: two pools' trades each stored once, volume sums, buys count txs; the $0.49 USDC side-pool sell is on the tape; dust never sets the price; extra pools add no RPC call", () => {
  const dir = mkdtempSync(join(tmpdir(), "sn-pool-set-"));
  const probe = `
const TOK = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const C = await import(${JSON.stringify(WEB + "lib/starknet/constants.ts")});
const { selector } = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
const STRK = C.STRK.address, USDC = C.USDC.address, CORE = C.EKUBO.core, SW = selector("Swapped"), TR = selector("Transfer");
const h = (n) => "0x" + BigInt(n).toString(16);
const ONE = 1n << 128n;
const E18 = 10n ** 18n;
const tok = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
const sqrtRatio = (raw1per0) => { const s = BigInt(Math.round(Math.sqrt(raw1per0) * 2 ** 64)) << 64n; return [h(s & (ONE - 1n)), h(s >> 128n)]; };
// pools: the main STRK pool (TOK is token0), a REAL 1% USDC pool and the 40% / 9950 dust USDC pool of the miss (USDC is token0)
const KEY = {
  main: [TOK, STRK, "0x1", "0x2", "0x0"],
  real: [USDC, TOK, h(ONE / 100n), h(200), "0x0"],
  dust: [USDC, TOK, h((ONE * 4n) / 10n), h(9950), "0x0"],
};
const MAINID = [TOK, STRK].map((a) => "0x" + BigInt(a).toString(16).padStart(64, "0")).join(":") + ":1:2:0";
const idOf = (k) => k.slice(0, 2).map((a) => "0x" + BigInt(a).toString(16).padStart(64, "0")).join(":") + ":" + BigInt(k[2]) + ":" + Number(BigInt(k[3])) + ":" + BigInt(k[4]);
// one Swapped event: the pool's deltas (positive = into the pool); tokRaw/qRaw signed from the pool's side
const swapped = (pool, tokRaw, qRaw, after) => {
  const k = KEY[pool], tokenIs0 = BigInt(k[0]) === BigInt(TOK);
  const [d0, d1] = tokenIs0 ? [tokRaw, qRaw] : [qRaw, tokRaw];
  const i = (v) => [h(v < 0n ? -v : v), v < 0n ? "0x1" : "0x0"];
  return { from_address: CORE, keys: [SW], data: ["0x0", ...k, "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", ...i(d0), ...i(d1), ...sqrtRatio(after)] };
};
const T1 = "0x0aaa", T2 = "0x0bbb", T3 = "0x0ccc";
const xfer = (from, to, raw) => ({ from_address: TOK, keys: [TR], data: [from, to, h(raw), "0x0"] });
// STRK at $0.10, USDC at $1. The market ~2.86e-5 per token (2.86e-4 STRK).
const txs = {
  "0xa1": { block: 990, events: [swapped("main", -tok(100000), 286n * E18 / 10n, 2.87e-4), xfer(CORE, T1, tok(100000))] },
  "0xa2": { block: 991, events: [swapped("main", tok(50000), -(143n * E18 / 10n), 2.85e-4), xfer(T2, CORE, tok(50000))] },
  "0xa3": { block: 992, events: [swapped("main", -tok(10000), 29n * E18 / 10n, 2.9e-4), xfer(CORE, T1, tok(10000))] },
  // 2026-12-10 02:31 UTC: 26,813.8 STARKPAD sold for 0.4856 USDC in the 40% pool (tx 0x435d4cc2...)
  "0xb": { block: 993, events: [swapped("dust", tok(26813.8), -485600n, 1 / (1.811e-5 * 1e6 / 1e18) ), xfer(T3, CORE, tok(26813.8))] },
  // one buy split over the main pool and the real USDC pool: ONE trade on the tape and in the counts
  "0xc": { block: 994, events: [swapped("main", -tok(20000), 572n * E18 / 100n, 2.87e-4), swapped("real", -tok(15000), 429000n, 1 / (2.87e-5 * 1e6 / 1e18)), xfer(CORE, T2, tok(35000))] },
};
let head = 1000, calls = {};
globalThis.fetch = async (url, o) => {
  const body = JSON.parse(o?.body ?? "{}");
  const ans = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
  if (Array.isArray(body)) return new Response("[]", { status: 200 });
  calls[body.method] = (calls[body.method] ?? 0) + 1;
  const p = body.params;
  switch (body.method) {
    case "starknet_blockNumber": return ans(head);
    case "starknet_getEvents": {
      const lo = p.filter.from_block.block_number, hi = p.filter.to_block.block_number;
      const evs = [];
      for (const [tx, x] of Object.entries(txs)) if (x.block >= lo && x.block <= hi) for (const e of x.events) if (e.from_address === CORE) evs.push({ ...e, transaction_hash: tx, block_number: x.block });
      return ans({ events: evs });
    }
    case "starknet_getTransactionReceipt": {
      const k = h(BigInt(p.transaction_hash)), x = txs[k];
      if (!x) return new Response("busy", { status: 503 });
      return ans({ transaction_hash: k, block_number: x.block, execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L2", events: x.events });
    }
    case "starknet_getBlockWithTxHashes": return ans({ block_number: p.block_id.block_number, timestamp: Math.floor(Date.now() / 1000) - (1000 - p.block_id.block_number) * 10, transactions: [] });
  }
  return new Response("offline", { status: 503 });
};
const M = await import(${JSON.stringify(WEB + "lib/server/starknet/market.ts")});
const S = await import(${JSON.stringify(WEB + "lib/server/tradeStore.ts")});
const I = await import(${JSON.stringify(WEB + "lib/server/tradeIndexer.ts")});
const W = await import(${JSON.stringify(WEB + "lib/server/starknet/swapWatch.ts")});
const T = await import(${JSON.stringify(WEB + "lib/server/terminal.ts")});
const CM = await import(${JSON.stringify(WEB + "lib/starknet/chartMerge.ts")});
const qS = { address: STRK, symbol: "STRK", decimals: 18 }, qU = { address: USDC, symbol: "USDC", decimals: 6 };
M.__seedMarketCtx(TOK, { decimals: 18, main: { key: { token0: TOK, token1: STRK, fee: 1n, tickSpacing: 2, extension: "0x0" }, tokenIs0: true, q: qS, usd: 0.1 }, usdOf: [[STRK, { q: qS, usd: 0.1 }], [USDC, { q: qU, usd: 1 }]] });
I.snSeedOurs([TOK]);
const id = S.streamId("term", "starknet", TOK);
// the token's pools as the market read stores them (the snapshot the read paths take their pool set from)
S.snapPut(id, { pools: [{ id: MAINID, price: true, real: true }, { id: idOf(KEY.real), price: false, real: true }, { id: idOf(KEY.dust), price: false, real: false }] });
await W.swapWatchStep(I.__snWatchHooks);
const stored = S.readTrades(id, { limit: 50 });
const live = I.terminalLiveAnswer("starknet", TOK, 0).trades;
const ans = I.terminalAnswer("starknet", TOK, TOK);
const out = {
  calls, mainId: MAINID, dustId: idOf(KEY.dust), realId: idOf(KEY.real),
  stored: stored.map((t) => [h(BigInt(t.txHash)), t.side, t.pool, Math.round(t.valueUsd * 1e4) / 1e4, t.priceAfterUsd ?? null, t.poolAfterUsd ?? null, t.priceUsd]),
  live: live.map((t) => h(BigInt(t.txHash))),
  oldGuard: CM.inBandWithMain(stored, MAINID).map((t) => h(BigInt(t.txHash))),
  candles: ans.candles.length,
};
// the windows: each trade once (the split buy is ONE buy), volume = every leg's USD
const st = { priceUsd: 2.86e-5, vol: {}, buys: {}, sells: {}, change: {} };
T.windowStats(st, live, 2.86e-4, STRK, true, MAINID);
out.stats = { vol: Math.round(st.vol.h24 * 1e4) / 1e4, buys: st.buys.h24, sells: st.sells.h24 };
console.log(JSON.stringify(out));
process.exit(0);`;
  const env = { ...process.env, NODE_ENV: "test", TRADE_STORE_PATH: join(dir, "t.sqlite") };
  for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "STARKNET_RPC_URL", "SN_TAPE_INGEST", "TRADE_INDEXER", "STARKPAD_POOL_POLICY_TEST_JSON"]) delete env[k];
  const r = JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: dir, encoding: "utf8", env, timeout: 90_000 }).trim().split("\n").at(-1));
  const byTx = Object.groupBy(r.stored, (x) => x[0]);
  // every landed trade stored: 3 main-pool trades, the dust-pool sell, and the split buy (one row per quote token)
  assert.deepEqual(Object.keys(byTx).sort(), ["0xa1", "0xa2", "0xa3", "0xb", "0xc"]);
  const miss = byTx["0xb"][0];
  assert.equal(miss[1], "sell");
  assert.equal(miss[2], r.dustId, "priced in its own pool (STARKPAD/USDC 40%, tick spacing 9950)");
  assert.equal(miss[3], 0.4856, "at its own pool's price, in USD");
  assert.ok(Math.abs(miss[6] / 1.811e-5 - 1) < 0.01);
  assert.equal(miss[4], null, "a dust fill never carries the header's priceAfterUsd: it can't move the price");
  assert.ok(miss[5] > 0, "its own pool's after-trade price, for candles of a real side pool only");
  // it reaches the tape (live poll and the stored answer); the old side-pool guard dropped it
  assert.ok(r.live.includes("0xb"), "the $0.49 USDC side-pool sell is on the tape");
  assert.ok(!r.oldGuard.includes("0xb"), "(the old guard's $1 floor + 1.5x band: the miss)");
  // the split buy: two legs stored (STRK and USDC), ONE buy counted, volume = both legs
  assert.equal(byTx["0xc"].length, 2);
  assert.deepEqual(byTx["0xc"].map((x) => x[2]).sort(), [r.mainId, r.realId].sort());
  assert.equal(r.stats.buys, 3, "0xa1, 0xa3 and the split 0xc: each trade once");
  assert.equal(r.stats.sells, 2);
  assert.equal(r.stats.vol, Math.round((2.86 + 1.43 + 0.29 + 0.4856 + 0.572 + 0.429) * 1e4) / 1e4, "every leg's USD, once");
  // candles: the real pools' fills only (3 main + 2 split legs), the dust sell never draws
  assert.equal(r.candles, 5);
  // extra pools cost no extra RPC call: one receipt per transaction (5), whatever the number of pools it touched
  assert.equal(r.calls.starknet_getTransactionReceipt, 5);
});

test("Pools list: the token page shows pair, fee, liquidity, 24h volume, deepest first; '-' for unknown; never another launchpad's name", async () => {
  const pl = read("components/starknet/PoolsList.tsx");
  assert.match(pl, /<div className="label mb-2">Pools<\/div>/);
  for (const h of ["Pair", "Fee", "Liquidity", "24h vol"]) assert.ok(pl.includes(`>${h}</th>`), h);
  assert.match(pl, /fmtUsdCompact\(p\.liquidityUsd\)/);
  assert.match(pl, /fmtUsdCompact\(p\.vol24Usd\)/);
  const page = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(page, /\{starknet && !!d\.pools\?\.length && <PoolsList pools=\{d\.pools\} symbol=\{symbol\} \/>\}/);
  assert.match(page, /chartFills\(allTrades as/, "the page folds the same real pools' fills as the server's chart");
  assert.match(read("app/api/starknet/chart/route.ts"), /pools: chartPoolsOf\(token\) \?\? null/);
  assert.match(read("lib/server/terminal.ts"), /\.\.\.\(poolList \? \{ pools: poolList \} : \{\}\)/);
  // nothing in the list, its rows or the rules names another launchpad
  for (const f of ["components/starknet/PoolsList.tsx", "lib/starknet/poolSet.ts", "lib/starknet/poolPolicy.ts", "lib/starknet/poolPolicy.json", "lib/server/starknet/poolPolicy.ts"]) assert.doesNotMatch(read(f), /launchy/i, f);
  const { fmtUsdCompact } = await import("../lib/format.ts");
  assert.equal(fmtUsdCompact(null), "-");
  // the fee label: 1%, 0.3%, 40%; unknown "-"
  const src = pl.match(/export const poolFeeLabel = ([^\n]+);/)[1].replace("(pct: number)", "(pct)");
  const label = new Function(`return ${src}`)();
  assert.deepEqual([label(1), label(0.3), label(40), label(0.05), label(NaN)], ["1%", "0.3%", "40%", "0.05%", "-"]);
});
