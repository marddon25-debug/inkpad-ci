// $STARKPAD chart spikes (owner screenshot 2026-12-06: $1-5.6M wicks over a ~$45k token). Cause: a transaction that sold
// into the main pool AND a mispriced side pool was one trade priced at the blend of both (100x the market), tagged with
// the main pool, so the dust filter kept it. Now: priced at its main-pool leg; the filter anchors on the main pool and
// drops a lone fill 3x off its neighbours on both sides. Run on the four real offending receipts + the real trade book.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
const MAIN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779:0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:3402823669209384634633746074317682114:20000:3069102572858550488022502642881126124465979142652634102034663754929745927506";

const PROBE = `
const fx = JSON.parse((await import("node:fs")).readFileSync(${JSON.stringify(WEB + "scripts/fixtures/starknet-starkpad-spikes.json")}, "utf8"));
globalThis.fetch = async () => new Response("offline", { status: 503 }); // no network: quote history falls back to the given price
const M = await import(${JSON.stringify(WEB + "lib/server/starknet/market.ts")});
const STRK = { q: { address: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", symbol: "STRK", decimals: 18 }, usd: 0.0638 };
const usdOf = new Map([[STRK.q.address, STRK]]);
const known = new Map(fx.txs.map((t) => [t.block_number, 1796526831]));
const run = (main) => M.tradesOf(fx.token, fx.txs.map((t) => t.hash), fx.txs.map((t) => ({ block_number: t.block_number, events: t.events })), usdOf, 18, known, main);
const fixed = await run(${JSON.stringify(MAIN)}), blended = await run(undefined);
const book = fx.book.sort((a, b) => a.time - b.time);
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const kept = M.sane(book, ${JSON.stringify(MAIN)});
const m = med(kept.map((t) => t.priceUsd));
console.log(JSON.stringify({ fixed: fixed.map((t) => [t.txHash.slice(0, 10), t.priceUsd, t.pool === ${JSON.stringify(MAIN)}]), blended: blended.map((t) => [t.txHash.slice(0, 10), t.priceUsd]), bookN: book.length, keptN: kept.length, worst: Math.max(...kept.map((t) => t.priceUsd / m)), bookWorst: Math.max(...book.map((t) => t.priceUsd / m)) }));`;

test("the real offending transactions price at the main pool, the book loses its spikes and keeps the rest", () => {
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE], {
    cwd: WEB, encoding: "utf8", env: { ...process.env, KV_REST_API_URL: "http://127.0.0.1:9/", KV_REST_API_TOKEN: "x", STARKNET_RPC_URL: "http://127.0.0.1:9/" }, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000,
  });
  const out = JSON.parse(raw.trim().split("\n").pop());
  // ~$5e-5 is the market (main pool); the blend read ~$5.6e-3 for 0x7e2872
  for (const [h, p, onMain] of out.fixed) { assert.ok(p > 1e-5 && p < 2e-4, `${h} priced at the main pool: ${p}`); assert.ok(onMain); }
  assert.ok(out.blended.some(([, p]) => p > 1e-3), "without the main pool the old blend shows (the bug, reproduced)");
  assert.ok(out.bookWorst > 50, "the stored book holds the 100x fills");
  assert.ok(out.worst < 3, `after the filter no fill is 3x the market (worst ${out.worst.toFixed(2)}x)`);
  assert.ok(out.keptN >= out.bookN - 12, `only the spikes go (${out.bookN} -> ${out.keptN})`);
});

test("a real move in the main pool stays (fills after it at the new price); the newest fills always stay", async () => {
  const PROBE2 = `const M = await import(${JSON.stringify(WEB + "lib/server/starknet/market.ts")});
    const P = "p"; const mk = (i, px) => ({ time: i, side: "buy", priceUsd: px, valueUsd: 1, tokenAmount: 1, quoteAmount: 1, trader: "0x1", txHash: "0x" + i, pool: P });
    const pump = Array.from({ length: 30 }, (_, i) => mk(i, i >= 15 ? 10 : 1));
    const tail = Array.from({ length: 20 }, (_, i) => mk(i, i === 19 ? 10 : 1));
    const spike = Array.from({ length: 20 }, (_, i) => mk(i, i === 10 ? 100 : 1));
    console.log(JSON.stringify([M.sane(pump, P).length, M.sane(tail, P).length, M.sane(spike, P).length]));`;
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE2], { cwd: WEB, encoding: "utf8", env: { ...process.env, KV_REST_API_URL: "http://127.0.0.1:9/", KV_REST_API_TOKEN: "x" }, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
  assert.deepEqual(JSON.parse(raw.trim().split("\n").pop()), [30, 20, 19]);
});

test("terminal: the stored tape and the live poll go through the guard; history from GeckoTerminal; markers off; starkpad.fun", async () => {
  const { readFileSync } = await import("node:fs");
  const r = (p) => readFileSync(WEB + p, "utf8");
  const ix = r("lib/server/tradeIndexer.ts");
  assert.match(ix, /if \(kind === "term" && chain === "starknet"\) \{/);
  assert.match(ix, /const kept = snGuard\(id, win\);/);
  assert.match(ix, /snSane\(rows\.filter\(\(t\) => !t\.pending\)/);
  assert.match(ix, /termTrades\(id, kind, q, \{ limit: TERM_CANDLES \}, chain\)/);
  assert.match(ix, /termTrades\(id, kind, q, \{ since, limit: 500 \}, chain\)/);
  const pg = r("app/(site)/terminal/[address]/page.tsx");
  assert.match(pg, /<PriceChart marksDefault=\{!starknet\}/);
  // history now merged on the server (gtHistory.ts): the browser never calls GeckoTerminal for a Starknet chart
  assert.doesNotMatch(pg, /snGtPool|snGtQ/);
  assert.match(r("lib/server/starknet/chart.ts"), /gtWins\(/);
  assert.match(r("components/PriceChart.tsx"), /const showMarks = marksPick \?\? marksDefault;/);
  assert.match(r("lib/server/terminal.ts"), /FEATURED_TOKENS\.some\(\(f\) => BigInt\(f\) === BigInt\(address\)\) \? \["https:\/\/starkpad\.fun"\]/);
});
