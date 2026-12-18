// The Starknet tape and price can no longer stand still behind one read that never comes back (2026-12-09: from
// 23:35 UTC every Starknet token's stats stopped being recomputed, and from 00:34 UTC the swap watch stopped stepping,
// so no new trade was stored and $STARKPAD read $46,964 against ~$34K on chain). Pinned here:
//  1. the watch: an ingest that never returns ends its step at a deadline (the next step runs); a step whose read never
//     comes back is given up, and when it wakes it cannot move the cursor back;
//  2. the watch's ingest reads on the TAPE's lane only (the pricing's own two reads included);
//  3. the forced catch-up never takes a stuck watch's cursor for the chain's head;
//  4. the legacy pending-row job is light: the store finds the rows, a stream with none is never asked again, a round
//     asks about a few transactions and the next round takes the next ones; a stream's run never waits for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");
const child = (probe, dir) => {
  const env = { ...process.env, NODE_ENV: "test", TRADE_STORE_PATH: join(dir, "t.sqlite") };
  for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "STARKNET_RPC_URL", "SN_TAPE_INGEST", "TRADE_INDEXER"]) delete env[k];
  return JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: dir, encoding: "utf8", env, timeout: 60_000 }).trim().split("\n").at(-1));
};

test("the watch: a hung ingest ends at its deadline; a step that never comes back is given up and cannot move the cursor", () => {
  const dir = mkdtempSync(join(tmpdir(), "sn-watch-deadline-"));
  const probe = `
const W = await import(${JSON.stringify(WEB + "lib/server/starknet/swapWatch.ts")});
let head = 1000, hang = null;
globalThis.fetch = async (url, o) => {
  const body = JSON.parse(o?.body ?? "{}");
  const ans = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
  if (body.method === "starknet_blockNumber") return ans(hang ? await hang : head); // (a hung read: this fetch ignores its abort signal)
  if (body.method === "starknet_getEvents") return ans({ events: [] });
  return new Response("offline", { status: 503 });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
W.WATCH_LIMITS.ingestMs = 80; W.WATCH_LIMITS.stepMaxMs = 200;
let ingests = 0;
const hooks = { onTraded: () => {}, onSwaps: () => (++ingests === 1 ? new Promise(() => {}) : undefined) };
// 1. the first ingest never returns
const t0 = Date.now();
await W.swapWatchStep(hooks);
out.ms1 = Date.now() - t0; out.s1 = W.swapWatchStats();
head = 1010;
await W.swapWatchStep(hooks);
out.s2 = W.swapWatchStats(); out.ingests = ingests;
// 2. a step whose read never comes back
let release; hang = new Promise((r) => { release = r; });
const stuck = W.swapWatchStep(hooks);
await sleep(30);
await W.swapWatchStep(hooks); // busy, and young: nothing
out.s3 = W.swapWatchStats();
await sleep(230);
hang = null; head = 1020;
await W.swapWatchStep(hooks); // the old step is given up, this one reads on
out.s4 = W.swapWatchStats();
release(900); // the old step wakes with an older head
await stuck; await sleep(20);
out.s5 = W.swapWatchStats();
head = 1030;
await W.swapWatchStep(hooks);
out.s6 = W.swapWatchStats();
console.log(JSON.stringify(out));
process.exit(0);`;
  const r = child(probe, dir);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.s1.cursor, 1000, "the cursor moved before the ingest");
  assert.ok(r.ms1 >= 70 && r.ms1 < 2_000, `the step ended at the deadline (${r.ms1} ms)`);
  assert.equal(r.s1.lateIngests, 1);
  assert.equal(r.s1.busyForMs, 0, "not busy any more");
  assert.match(r.s1.err, /^ingest: still running after/);
  assert.equal(r.s2.cursor, 1010, "the next step runs");
  assert.equal(r.ingests, 2);
  assert.equal(r.s3.cursor, 1010);
  assert.ok(r.s3.busyForMs > 0 && r.s3.abandoned === 0, "a young busy step is left alone (one read at a time)");
  assert.equal(r.s4.abandoned, 1, "given up after stepMaxMs");
  assert.equal(r.s4.cursor, 1020, "and the watch reads on");
  assert.equal(r.s5.cursor, 1020, "the old step woke with head 900: the cursor did not move");
  assert.equal(r.s5.busyForMs, 0);
  assert.equal(r.s6.cursor, 1030, "still stepping");
  assert.equal(r.s6.abandoned, 1);
});

test("the store finds pending transactions itself; the round rule takes the next ones each time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sn-pending-txs-"));
  const probe = `
const S = await import(${JSON.stringify(WEB + "lib/server/tradeStore.ts")});
const st = S.ensureStream("term", "starknet", "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d");
const row = (tx, t, pending, li = 0) => ({ tx, li, side: "buy", t, b: 0, amt: "1", j: { txHash: tx, time: t, side: "buy", ...(pending ? { pending: true } : {}) } });
S.appendTrades(st.id, [row("0xa", 100, false), row("0xb", 300, true), row("0xb", 300, true, 1), row("0xc", 200, true), row("0xd", 400, false)]);
const out = { first: S.pendingTxs(st.id), other: S.pendingTxs("term|starknet|0x1") };
S.settlePendingTx(st.id, "0xb", true);
out.afterLanded = S.pendingTxs(st.id);
S.settlePendingTx(st.id, "0xc", false);
out.afterDropped = S.pendingTxs(st.id);
out.rows = S.readTrades(st.id, { limit: 50 }).map((t) => [t.txHash, !!t.pending]);
console.log(JSON.stringify(out));
process.exit(0);`;
  const r = child(probe, dir);
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(r.first, [{ tx: "0xc", time: 200 }, { tx: "0xb", time: 300 }], "one entry per transaction, oldest first, landed rows never");
  assert.deepEqual(r.other, []);
  assert.deepEqual(r.afterLanded, [{ tx: "0xc", time: 200 }]);
  assert.deepEqual(r.afterDropped, []);
  assert.deepEqual(r.rows, [["0xa", false], ["0xb", false], ["0xb", false], ["0xd", false]]);

  const { settleRound } = await import(WEB + "lib/server/starknet/pendingVerdict.ts");
  const all = ["a", "b", "c", "d", "e"];
  assert.deepEqual(settleRound(all, 0, 2), { txs: ["a", "b"], next: 2 });
  assert.deepEqual(settleRound(all, 2, 2), { txs: ["c", "d"], next: 4 });
  assert.deepEqual(settleRound(all, 4, 2), { txs: ["e", "a"], next: 1 }, "wraps: every transaction gets its turn");
  assert.deepEqual(settleRound(all, 0, 9), { txs: all, next: 0 }, "never the same one twice in a round");
  assert.deepEqual(settleRound(all, 7, 1), { txs: ["c"], next: 3 }, "a list that shrank since the last round");
  assert.deepEqual(settleRound([], 3, 4), { txs: [], next: 0 });
  assert.deepEqual(settleRound(all, 0, 0), { txs: [], next: 0 });
  // 1,102 stuck transactions at 4 a minute: every one is asked within a day, never 80 reads every 30 s
  let from = 0; const seen = new Set();
  const many = Array.from({ length: 1_102 }, (_, i) => i);
  for (let i = 0; i < Math.ceil(1_102 / 4); i++) { const x = settleRound(many, from, 4); x.txs.forEach((t) => seen.add(t)); from = x.next; }
  assert.equal(seen.size, 1_102);
});

test("wiring: tape-lane ingest, the catch-up's head, the light settle job", () => {
  const sw = read("lib/server/starknet/swapWatch.ts");
  assert.match(sw, /export const WATCH_LIMITS = \{ ingestMs: 20_000, stepMaxMs: 90_000 \};/);
  assert.match(sw, /if \(s\.busy && Date\.now\(\) - s\.busyAt >= WATCH_LIMITS\.stepMaxMs\) \{/);
  assert.match(sw, /if \(!mine\(\)\) return;\n\s+const next = advanceCursor\(/, "a given-up step never moves the cursor");
  assert.match(sw, /await runIngest\(h, batch\)\.catch\(/);
  assert.doesNotMatch(sw, /await Promise\.resolve\(h\.onSwaps/, "no ingest is awaited without the deadline");
  assert.match(sw, /if \(mine\(\)\) \{\n\s+s\.stepMs = Date\.now\(\) - t0;\n\s+s\.busy = false;/);

  const mk = read("lib/server/starknet/market.ts");
  const tr = mk.slice(mk.indexOf("export async function tradesOf"), mk.indexOf("const poolMemo"));
  assert.match(tr, /via: BatchFn = batch\): Promise<LaunchTrade\[\]>/);
  assert.equal((tr.match(/await via</g) || []).length, 2, "the block headers and the senders");
  assert.doesNotMatch(tr, /await batch</, "no read of its own on the shared lane when a reader is passed");
  assert.match(mk, /c\.usdOf, c\.decimals, ts, poolId\(c\.main\.key\), via\);/);

  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /landedTradesOf\(st\.token, hashes, hashes\.map\(\(h\) => got\.rcs\.get\(h\)\), got\.ts, tapeBatch\)/);
  const tb = ix.slice(ix.indexOf("const tapeBatch"), ix.indexOf("async function snIngestTxs"));
  assert.match(tb, /await tapeRpcMany<T>\(calls\)/);
  assert.doesNotMatch(tb, /snRpc|batch\(/);
  const cu = ix.slice(ix.indexOf("async function snForceCatchUp"), ix.indexOf("function snOnGap"));
  assert.match(cu, /const head = ws\.cursor && Date\.now\(\) - ws\.lastAt < 30_000 \? ws\.cursor : Number\(await tapeRpc<number>\("starknet_blockNumber", \[\]\)\);/);
  assert.doesNotMatch(cu, /swapWatchStats\(\)\.cursor \|\|/);

  const sp = ix.slice(ix.indexOf("async function settlePending"), ix.indexOf("export const SN_OURS_EVERY_MS"));
  assert.match(ix, /export const SETTLE_EVERY_MS = 60_000;\nexport const SETTLE_TXS = 4;/);
  assert.doesNotMatch(sp, /readTrades/, "no stream's whole tape is read and parsed to look for pending rows");
  assert.match(sp, /const all = pendingTxs\(st\.id\);\n\s+if \(!all\) return;\n\s+if \(!all\.length\) \{[^\n]*settleNone\.add\(st\.id\); return; \}/);
  assert.match(sp, /if \(settleNone\.has\(st\.id\) \|\| settleBusy\.has\(st\.id\)\) return;/);
  assert.match(sp, /settleRound\(all, settleFrom\.get\(st\.id\) \?\? 0, SETTLE_TXS\)/);
  assert.match(sp, /finally \{\n\s+settleBusy\.delete\(st\.id\);/);
  assert.match(ix, /if \(st\.chain === "starknet"\) void settlePending\(st\)\.catch\(\(\) => \{\}\);/, "the stream's run never waits for it");
  assert.doesNotMatch(ix, /await settlePending\(/);
});
