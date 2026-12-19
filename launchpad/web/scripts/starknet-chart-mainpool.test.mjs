// $STARKPAD 15m chart 3x too high (live 2026-12-06 14:50 UTC: a 7.8e-4 high, MC axis $800K, against GeckoTerminal's
// main-pool 2.65e-4 peak). Cause: the chart quote was stored as USDC (its USDC pairs had a few hours of Ekubo history),
// so the candles came from the 25%-fee and 40%-fee STARKPAD/USDC side pools, whose fills include the fee (2-3x off).
// Now: the main pool's quote and pool, GeckoTerminal's main-pool candles win wherever they reach, dust wicks dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
const CM = await import("../lib/starknet/chartMerge.ts");
const read = (p) => readFileSync(WEB + p, "utf8");

const MAIN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779:0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:3402823669209384634633746074317682114:20000:3069102572858550488022502642881126124465979142652634102034663754929745927506";
const USDC25 = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb:0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779:85070591730234615865843651857942052864:354892:1919341413504682506464537888213340599793174343085035697059721110464975114204";

test("main pool named: a high-fee side pool's fills never join the chart, even when they outweigh it", () => {
  // the real 13:12-13:13 burst: USDC 25% pool fills at 4.4e-4 / 6.2e-4 while the main pool traded ~1.7e-4
  const f = [
    { time: 1, priceUsd: 1.7e-4, valueUsd: 5, pool: MAIN },
    { time: 2, priceUsd: 4.43e-4, valueUsd: 67.69, pool: USDC25 },
    { time: 3, priceUsd: 6.16e-4, valueUsd: 52.66, pool: USDC25 },
    { time: 4, priceUsd: 1.72e-4, valueUsd: 3 },
  ];
  assert.deepEqual(CM.mainPoolFills(f).map((x) => x.time), [2, 3, 4], "by volume alone the side pool wins (the bug's shape)");
  assert.deepEqual(CM.mainPoolFills(f, MAIN).map((x) => x.time), [1, 4]);
  // a main pool with no fill in the window: falls back to the volume rule (never an empty chart)
  assert.equal(CM.mainPoolFills(f.slice(1, 3), MAIN).length, 2);
});

test("tape (2026-12-10 rule, lib/starknet/poolSet.ts tapeFills): every pool's fills are listed at their own price, no dollar floor; only a dust pool's fill 3x or more off the price pool's goes", async () => {
  const PS = await import("../lib/starknet/poolSet.ts");
  const ETH = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779:0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7:255211775190703847597530955573826158592:19803:0";
  const m = (t, p, v = 20) => ({ time: t, priceUsd: p, valueUsd: v, pool: MAIN });
  // the real 13:12-13:13 fills between main-pool fills around 1.7e-4
  const tr = [m(1, 1.68e-4), m(2, 1.7e-4), m(3, 1.72e-4),
    { time: 4, priceUsd: 4.43e-4, valueUsd: 67.69, pool: USDC25 }, { time: 5, priceUsd: 5.385e-4, valueUsd: 0.13, pool: ETH },
    { time: 6, priceUsd: 1.95e-4, valueUsd: 4.85, pool: USDC25 }, { time: 7, priceUsd: 1.8e-4, valueUsd: 0.4, pool: USDC25 },
    m(8, 1.71e-4, 0.05), m(9, 1.69e-4), m(10, 1.73e-4)];
  // (the old guard's $1 floor and 1.5x band dropped 4, 5 and 7: real trades. Now only 5, 3.2x off, goes; 4 is 2.6x: kept)
  assert.deepEqual(PS.tapeFills(tr, { price: MAIN }).map((x) => x.time), [1, 2, 3, 4, 6, 7, 8, 9, 10]);
  assert.deepEqual(PS.tapeFills(tr).map((x) => x.time), [1, 2, 3, 4, 6, 7, 8, 9, 10], "price pool inferred by volume");
  // a REAL side pool (enough liquidity) is never judged against the price pool: its fills all stay
  assert.deepEqual(PS.tapeFills(tr, { price: MAIN, real: [MAIN, ETH] }).map((x) => x.time), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // too few price-pool neighbours to judge: kept
  assert.equal(PS.tapeFills([m(1, 1e-4), { time: 2, priceUsd: 5e-4, valueUsd: 9, pool: USDC25 }], { price: MAIN }).length, 2);
  // the old guard stays importable (chartMerge.ts) but no read path uses it
  assert.equal(CM.inBandWithMain(tr, MAIN).length, 7);
  assert.match(read("lib/server/terminal.ts"), /tapeFills\(tm\.trades, pset \?\? \{ price: tm\.poolId \}\)/);
  assert.doesNotMatch(read("lib/server/terminal.ts"), /inBandWithMain/);
  // the tape, the older pages, the big-buys feed and the Live strip's recent-swaps seed all go through snGuard
  const ix = read("lib/server/tradeIndexer.ts");
  assert.doesNotMatch(ix, /inBandWithMain/);
  assert.equal(ix.match(/= snGuard\((?:id|st\.id), (?:win|page\.trades as T\[\])\)/g).length, 4);
});

test("GT's main-pool candles win for every bucket they cover; its newest (partial) bucket and later are ours, seamless", () => {
  const S = 900;
  const gt = [0, 1, 2, 3].map((i) => ({ time: (10 + i) * S, open: 1, high: 1.2, low: 0.9, close: 1 + i / 10, volume: 5 }));
  const ours = [
    { time: 5 * S, open: 0.5, high: 0.6, low: 0.5, close: 0.6, volume: 1 }, // before GT: kept
    { time: 11 * S, open: 3, high: 9, low: 3, close: 3, volume: 1 }, // inside GT: GT's wins
    { time: 12.5 * S - 450, open: 4, high: 4, low: 4, close: 4, volume: 1 }, // inside GT span, no GT candle: dropped
    { time: 13 * S, open: 1.25, high: 1.4, low: 1.2, close: 1.35, volume: 2 }, // GT's newest bucket: ours
    { time: 14 * S, open: 1.35, high: 1.5, low: 1.3, close: 1.45, volume: 2 },
  ];
  const out = CM.gtWins(ours, gt, S);
  assert.deepEqual(out.map((c) => c.time / S), [5, 10, 11, 12, 13, 14]);
  assert.equal(out[2].high, 1.2, "GT's candle, not ours");
  assert.equal(out[4].open, gt[2].close, "ours open at GT's last close");
  assert.ok(out[4].low <= out[4].open && out[4].high >= out[4].open);
  assert.equal(CM.gtWins(ours, gt.slice(0, 1), S), ours, "one GT candle (partial only): ours as they are");
});

test("Ekubo wicks: a dust pool's extreme past 2x is dropped (not drawn at 2x); real wicks within 2x stay; USDC only for a pair without history", () => {
  const PROBE = `const C = await import(${JSON.stringify(WEB + "lib/server/starknet/chart.ts")});
    console.log(JSON.stringify({ dust: C.ekuboWicks(1, 0.9, 200, 0.001), real: C.ekuboWicks(1, 0.9, 1.6, 0.5), usdcSide: C.preferUsdc(96, 24), usdcEmpty: C.preferUsdc(1, 40), usdcThin: C.preferUsdc(0, 4) }));`;
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE], {
    cwd: WEB, encoding: "utf8", env: { ...process.env, KV_REST_API_URL: "http://127.0.0.1:9/", KV_REST_API_TOKEN: "x", STARKNET_RPC_URL: "http://127.0.0.1:9/" }, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000,
  });
  const o = JSON.parse(raw.trim().split("\n").pop());
  assert.deepEqual(o.dust, [1, 0.9]);
  assert.deepEqual(o.real, [1.6, 0.5]);
  assert.equal(o.usdcSide, false, "$STARKPAD: 96 STRK buckets vs 24 USDC side-pool buckets stays on STRK");
  assert.equal(o.usdcEmpty, true);
  assert.equal(o.usdcThin, false);
});

test("wired: chart quote/store keys bumped, main pool passed to the fills and the page, change ref from the main pool", async () => {
  const c = read("lib/server/starknet/chart.ts");
  assert.match(c, /`starknet:chartquote:v2:\$\{token\}`/);
  assert.match(c, /`starknet:chart:v2:\$\{k\}`/);
  assert.match(c, /if \(preferUsdc\(own\.size, usd\.size\)\) quote = USDC;/);
  // (2026-12-10: the real pools' fills once the market read measured them, lib/starknet/poolSet.ts chartFills; before
  // that the main pool's, as before)
  assert.match(c, /const raw = tm\?\.trades \?\? tape\?\.trades \?\? \[\];/);
  assert.match(c, /chartFills\(raw, pset\) \?\? mainPoolFills\(fillsForQuote\(raw, quote\.address\), tm\?\.poolId\)/);
  assert.match(read("app/api/starknet/chart/route.ts"), /pool: chartPoolOf\(token\) \?\? null/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /mainPoolFills\(fillsForQuote\(allTrades as \(TerminalTrade & \{ pool\?: string \}\)\[\], snQuote\), snPool\)/);
  const t = read("lib/server/terminal.ts");
  assert.match(t, /windowStats\(out, trades \?\? \[\], chain\?\.priceQuote \?\? out\.priceNative, chain\?\.quote\?\.address, false, chain\?\.poolId\)/);
});

test("24h/1h change: the reference fill is a main-pool fill, not a side pool's fee-inclusive price", () => {
  const PROBE = `const T = await import(${JSON.stringify(WEB + "lib/server/terminal.ts")});
    const now = Date.now() / 1000, MAIN = ${JSON.stringify(MAIN)}, SIDE = ${JSON.stringify(USDC25)};
    const tr = [
      { time: now - 7200, side: "buy", priceUsd: 1e-4, valueUsd: 10, pool: MAIN },
      { time: now - 3700, side: "buy", priceUsd: 3e-4, valueUsd: 10, pool: SIDE },
      { time: now - 100, side: "sell", priceUsd: 2.9e-4, valueUsd: 10, pool: SIDE },
      { time: now - 60, side: "buy", priceUsd: 1.1e-4, valueUsd: 10, pool: MAIN },
    ];
    const z = () => ({ m5: 0, h1: 0, h6: 0, h24: 0 });
    const mk = () => ({ priceUsd: 1.1e-4, priceNative: 0, mcapUsd: 0, fdvUsd: 0, liquidityUsd: 0, vol: z(), buys: z(), sells: z(), change: z() });
    const a = mk(), b = mk();
    T.windowStats(a, tr, 0, undefined, false, MAIN);
    T.windowStats(b, tr, 0, undefined, false);
    console.log(JSON.stringify({ main: a.change.h1, any: b.change.h1, vol: a.vol.h1 }));`;
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE], {
    cwd: WEB, encoding: "utf8", env: { ...process.env, KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "http://127.0.0.1:9/" }, stdio: ["ignore", "pipe", "inherit"], timeout: 90_000,
  });
  const o = JSON.parse(raw.trim().split("\n").pop());
  assert.ok(Math.abs(o.main - 10) < 0.5, `h1 change from the main pool's 1e-4: ${o.main}`);
  assert.ok(o.any < -50, `without the main pool the side pool's 3e-4 is the reference (the bug): ${o.any}`);
  assert.ok(Math.abs(o.vol - 20) < 1e-9, "volume still counts every pool");
});

test("a bucket after the oldest fill with no fill of the chart's pools is flat at the previous close ($CUIT 15m 2026-12-19: a side-pool-only bucket drew a 2.4x spike)", () => {
  const I = 900, t0 = 1796656500;
  const c = (k, o, h, l, cl, v = 1) => ({ time: t0 + k * I, open: o, high: h, low: l, close: cl, volume: v });
  const candles = [c(0, 2.0, 2.1, 1.9, 2.04), c(1, 2.04, 2.1, 2.0, 2.04), c(2, 2.04, 5.03, 2.04, 5.03, 0), c(3, 5.03, 5.03, 1.92, 1.92), c(4, 1.92, 2.0, 1.9, 1.95)];
  const fills = [{ time: t0 + 10, priceUsd: 2.04, valueUsd: 50 }, { time: t0 + I + 10, priceUsd: 2.04, valueUsd: 50 }, { time: t0 + 3 * I + 10, priceUsd: 1.92, valueUsd: 50 }, { time: t0 + 4 * I + 10, priceUsd: 1.95, valueUsd: 50 }];
  const out = CM.flatUnfilled(candles, fills, I);
  assert.deepEqual([out[2].open, out[2].high, out[2].low, out[2].close], [2.04, 2.04, 2.04, 2.04]);
  assert.equal(out[3].open, 2.04);
  assert.equal(out[3].high, 2.04);
  assert.equal(Math.max(...out.map((x) => x.high)), 2.1);
  assert.equal(candles[2].close, 5.03, "input untouched");
  // buckets before the oldest fill stay as Ekubo drew them; no fills: unchanged input returned
  const early = [c(-2, 1, 9, 1, 9), ...candles];
  assert.equal(CM.flatUnfilled(early, fills, I)[0].high, 9);
  assert.equal(CM.flatUnfilled(candles, [], I), candles);
  assert.match(read("lib/server/starknet/chart.ts"), /flatUnfilled\(mergeFills\(out, fills, interval\), fills, interval\)/);
});
