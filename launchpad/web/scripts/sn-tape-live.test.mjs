// The STARKPad trade tape stays live (2026-12-08: the $STARKPAD tape ran 10-17 min behind the chain because a tape row
// was written only by the whole terminal compute, starved in the shared background RPC lane). Pinned here:
//  1. the swap watch's rules: gaps split into ranges, the cursor never moves past a range that failed, a fresh process
//     reads back, a long outage hands the skipped span to the catch-up; the lag and catch-up rules;
//  2. LIVENESS: one watch step stores a followed token's trade straight from the chain's Swapped events (no terminal
//     compute), only with a SUCCEEDED receipt in an accepted block; a reverted or missing receipt is never a row; a
//     failed receipt read is retried by the next step; the lag metric shows the miss, then 0;
//  3. a getEvents range that fails is read again (no skipped block), and the health route is internal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");

test("watch rules: ranges, cursor, restart, outage; lag and catch-up rules", async () => {
  const L = await import(WEB + "lib/starknet/tapeLive.ts");
  assert.deepEqual(L.planRanges(101, 130, 15, 12), [[101, 115], [116, 130]]);
  assert.deepEqual(L.planRanges(101, 100, 15, 12), []);
  assert.equal(L.planRanges(1, 10_000, 15, 12).length, 12, "bounded per step");
  const r = [[101, 115], [116, 130], [131, 140]];
  assert.equal(L.advanceCursor(100, r, [true, true, true]), 140);
  assert.equal(L.advanceCursor(100, r, [true, false, true]), 115, "never past a failed range");
  assert.equal(L.advanceCursor(100, r, [false, true, true]), 100);
  assert.deepEqual(L.startCursor(0, 1000, 180, 2400), { cursor: 820, skipped: null }, "a fresh process reads back");
  assert.deepEqual(L.startCursor(900, 1000, 180, 2400), { cursor: 900, skipped: null });
  assert.deepEqual(L.startCursor(100, 5000, 180, 2400), { cursor: 2600, skipped: [101, 2600] }, "an outage goes to the catch-up");
  assert.equal(L.tapeLagS(1000, 1000), 0);
  assert.equal(L.tapeLagS(1000, 900), 100);
  assert.equal(L.tapeLagS(0, 900), 0, "a quiet pool is never behind");
  assert.equal(L.needsCatchUp({ lagS: 30, seenAgoS: 5, lastForcedAgoS: 999 }), false, "the next step retries first");
  assert.equal(L.needsCatchUp({ lagS: 30, seenAgoS: 25, lastForcedAgoS: 999 }), true);
  assert.equal(L.needsCatchUp({ lagS: 30, seenAgoS: 25, lastForcedAgoS: 10 }), false, "once a minute at most");
  assert.equal(L.needsCatchUp({ lagS: 0, seenAgoS: 99, lastForcedAgoS: 999 }), false);
});

test("liveness: a landed trade is stored from the watch's events within one step; reverted/missing never", () => {
  const dir = mkdtempSync(join(tmpdir(), "sn-tape-live-"));
  const probe = `
const TOK = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const C = await import(${JSON.stringify(WEB + "lib/starknet/constants.ts")});
const { selector } = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
const STRK = C.STRK, CORE = C.EKUBO.core, SW = selector("Swapped"), TR = selector("Transfer");
const TRADER = "0x0123";
const h = (n) => "0x" + n.toString(16);
let head = 1000, failC = true, failRange = false, rangeCalls = 0;
const ts = (b) => 1_700_000_000 + b * 2;
const swap = (tx, block) => ({ from_address: CORE, keys: [SW], transaction_hash: tx, block_number: block,
  data: ["0x0", TOK, STRK.address, "0x1", "0x2", "0x0", "0x0","0x0","0x0","0x0","0x0","0x0", h(5n * 10n**18n), "0x1", h(2n * 10n**18n), "0x0", h(1n << 128n), "0x0"] });
const txs = { "0xa": { block: 995, status: "SUCCEEDED" }, "0xb": { block: 996, status: "REVERTED" }, "0xc": { block: 998, status: "SUCCEEDED" } };
globalThis.fetch = async (url, o) => {
  const body = JSON.parse(o?.body ?? "{}");
  const ans = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
  if (Array.isArray(body)) return new Response("[]", { status: 200 });
  const p = body.params;
  switch (body.method) {
    case "starknet_blockNumber": return ans(head);
    case "starknet_getEvents": {
      rangeCalls++;
      const lo = p.filter.from_block.block_number, hi = p.filter.to_block.block_number;
      if (failRange && lo <= 1003 && hi >= 1003) return new Response("busy", { status: 503 });
      const evs = [];
      for (const [tx, x] of Object.entries(txs)) if (x.block >= lo && x.block <= hi) evs.push(swap(tx, x.block));
      return ans({ events: evs });
    }
    case "starknet_getTransactionReceipt": {
      const k = h(BigInt(p.transaction_hash));
      const x = txs[k];
      if (!x || (k === "0xc" && failC)) return new Response("busy", { status: 503 });
      return ans({ transaction_hash: k, block_number: x.block, execution_status: x.status, finality_status: "ACCEPTED_ON_L2",
        events: [swap(k, x.block), { from_address: TOK, keys: [TR], data: [CORE, TRADER, h(5n * 10n**18n), "0x0"] }] });
    }
    case "starknet_getBlockWithTxHashes": return ans({ block_number: p.block_id.block_number, timestamp: ts(p.block_id.block_number), transactions: [] });
  }
  return new Response("offline", { status: 503 });
};
const M = await import(${JSON.stringify(WEB + "lib/server/starknet/market.ts")});
const S = await import(${JSON.stringify(WEB + "lib/server/tradeStore.ts")});
const I = await import(${JSON.stringify(WEB + "lib/server/tradeIndexer.ts")});
const W = await import(${JSON.stringify(WEB + "lib/server/starknet/swapWatch.ts")});
const q = { address: STRK.address, symbol: "STRK", decimals: 18 };
M.__seedMarketCtx(TOK, { decimals: 18, main: { key: { token0: TOK, token1: STRK.address, fee: 1n, tickSpacing: 2, extension: "0x0" }, tokenIs0: true, q, usd: 0.1 }, usdOf: [[STRK.address, { q, usd: 0.1 }]] });
I.snSeedOurs([TOK]);
const id = S.streamId("term", "starknet", TOK);
const rows = () => S.readTrades(id, { limit: 50 }).map((t) => [h(BigInt(t.txHash)), t.side, t.time, t.pending ?? false, Math.round(t.valueUsd * 100) / 100]);
const out = {};
await W.swapWatchStep(I.__snWatchHooks);
out.step1 = rows(); out.lag1 = I.snTapeLag().tokens.find((x) => x.token === TOK)?.lagS ?? 0; out.cursor1 = W.swapWatchStats().cursor;
failC = false;
await W.swapWatchStep(I.__snWatchHooks);
out.step2 = rows(); out.lag2 = I.snTapeLag().tokens.find((x) => x.token === TOK)?.lagS ?? 0;
// a failed getEvents range: the cursor stops before it, and the next step reads it
txs["0xd"] = { block: 1003, status: "SUCCEEDED" };
head = 1010; failRange = true;
await W.swapWatchStep(I.__snWatchHooks);
out.cursor3 = W.swapWatchStats().cursor; out.has3 = rows().some((r) => r[0] === "0xd");
failRange = false;
await W.swapWatchStep(I.__snWatchHooks);
out.cursor4 = W.swapWatchStats().cursor; out.has4 = rows().some((r) => r[0] === "0xd");
console.log(JSON.stringify(out));
process.exit(0);`;
  const env = { ...process.env, NODE_ENV: "test", TRADE_STORE_PATH: join(dir, "t.sqlite") };
  for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "STARKNET_RPC_URL", "SN_TAPE_INGEST", "TRADE_INDEXER"]) delete env[k];
  const r = JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: dir, encoding: "utf8", env, timeout: 60_000 }).trim().split("\n").at(-1));
  // step 1: the landed trade is stored at its block's time, a buy of 5 tokens for 2 STRK ($0.20); the reverted one never;
  // the one whose receipt could not be read is not stored yet, and the lag metric shows it
  assert.deepEqual(r.step1, [["0xa", "buy", 1_700_000_000 + 995 * 2, false, 0.2]]);
  assert.ok(r.lag1 > 0, "the missing trade shows as lag");
  assert.equal(r.cursor1, 1000);
  // step 2 (no new block): the failed read is retried and lands; the lag is 0
  assert.deepEqual(r.step2.map((x) => x[0]), ["0xa", "0xc"]);
  assert.equal(r.lag2, 0);
  // a failed range: never skipped
  assert.ok(r.cursor3 < 1003 && !r.has3, "the cursor stops before the failed range");
  assert.equal(r.cursor4, 1010);
  assert.ok(r.has4, "the next step reads it");
});

test("the tape's wiring: the watch feeds the store, the tape lane is its own, the health route is internal", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /startSwapWatch\(__snWatchHooks\)/);
  assert.match(ix, /landedTradesOf\(/, "ingest prices trades like the market read");
  assert.match(ix, /snForceCatchUp\(st\.token, newest/, "a 'behind' tape forces a catch-up, not only a log line");
  const sw = read("lib/server/starknet/swapWatch.ts");
  assert.match(sw, /from "\.\/tapeRpc"/);
  assert.doesNotMatch(sw, /snRpc/, "the watch never queues in the shared lane");
  const mk = read("lib/server/starknet/market.ts");
  assert.match(mk, /execution_status === "SUCCEEDED" && \(rc\.finality_status === "ACCEPTED_ON_L2" \|\| rc\.finality_status === "ACCEPTED_ON_L1"\)/, "success receipt in an accepted block only");
  const rt = read("app/api/starknet/tape-health/route.ts");
  assert.match(rt, /cf-connecting-ip/);
  assert.match(rt, /status: 404/);
});
