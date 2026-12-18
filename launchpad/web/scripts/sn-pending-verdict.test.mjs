// Audit 2026-12-07 (snap16 pending cleanup): a stored `pending` Starknet trade may be DELETED only on the chain's word.
// Before: ONE node's "Transaction hash not found" on a 10-min-old row deleted it (a node behind the chain, a fallback
// host that doesn't keep the tx), and both servers sharing the live store during the zero-downtime switch ran it.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { pendingVerdict, TXN_HASH_NOT_FOUND: NF, CONFIRM_GAP_MS } = await import("../lib/server/starknet/pendingVerdict.ts");
const now = 1_800_000_000_000;
const old = now / 1000 - 3_600;
const nf = { ok: false, code: NF };
const down = { ok: false, down: true };
const rc = (finality_status, execution_status) => ({ ok: true, v: { finality_status, execution_status } });

test("repro: one lagging node's 'not found' while another has the receipt -> landed, never deleted", () => {
  assert.equal(pendingVerdict([nf, rc("ACCEPTED_ON_L2", "SUCCEEDED"), nf], old, now, now - 600_000).verdict, "landed");
});

test("repro: a node down / 429 / time-out never counts as 'never landed'", () => {
  assert.equal(pendingVerdict([nf, nf, down], old, now, now - 600_000).verdict, "wait");
  assert.equal(pendingVerdict([down, down, down], old, now, now - 600_000).verdict, "wait");
  assert.equal(pendingVerdict([nf, { ok: false, code: -32603 }], old, now, now - 600_000).verdict, "wait", "another JSON-RPC error is not 'not found'");
});

test("repro: a single node (or one answering) saying 'not found' is not enough", () => {
  assert.equal(pendingVerdict([nf], old, now, now - 600_000).verdict, "wait");
});

test("dropped needs: every node not found (2+), 10 min old, and a second round 2+ min after the first", () => {
  const first = pendingVerdict([nf, nf, nf], old, now, undefined);
  assert.deepEqual(first, { verdict: "wait", strike: true });
  assert.equal(pendingVerdict([nf, nf, nf], old, now, now - CONFIRM_GAP_MS + 1).verdict, "wait");
  assert.equal(pendingVerdict([nf, nf, nf], old, now, now - CONFIRM_GAP_MS).verdict, "dropped");
  assert.equal(pendingVerdict([nf, nf, nf], now / 1000 - 300, now, now - 600_000).verdict, "wait", "younger than 10 min");
  assert.equal(pendingVerdict([nf, nf, nf], NaN, now, now - 600_000).verdict, "wait", "unknown time");
});

test("receipts: reverted deletes; pre-confirmed waits; accepted+succeeded keeps", () => {
  assert.equal(pendingVerdict([rc("ACCEPTED_ON_L2", "REVERTED")], old, now).verdict, "reverted");
  assert.equal(pendingVerdict([rc("PRE_CONFIRMED", "SUCCEEDED"), nf], old, now).verdict, "wait");
  assert.equal(pendingVerdict([rc("ACCEPTED_ON_L1", "SUCCEEDED")], old, now).verdict, "landed");
});

test("wiring: leader only, every node asked, no single-node regex on the message", () => {
  const ix = readFileSync(new URL("../lib/server/tradeIndexer.ts", import.meta.url), "utf8");
  const f = ix.slice(ix.indexOf("async function settlePending"), ix.indexOf("export const SN_OURS_EVERY_MS"));
  assert.match(f, /if \(!isLeader\(\)\) return;/);
  assert.match(f, /snRpcEachNode<[^>]+>\("starknet_getTransactionReceipt"/);
  assert.match(f, /verdict === "reverted" \|\| verdict === "dropped"\) settlePendingTx\(st\.id, h, false\)/);
  assert.doesNotMatch(f, /hash not found|TXN_HASH_NOT_FOUND/i);
  const rpc = readFileSync(new URL("../lib/server/starknet/rpc.ts", import.meta.url), "utf8");
  const each = rpc.slice(rpc.indexOf("export async function snRpcEachNode"), rpc.indexOf("export const selector"));
  assert.match(each, /if \(isRateLimit\(j\.error\)\) \{ bench\(url\); return \{ url, ok: false, down: true \}; \}/, "a 429 in JSON-RPC is 'down'");
  assert.match(each, /catch \{\n\s+return \{ url, ok: false, down: true \};/, "a time-out is 'down'");
});

test("a stored pending row is never 'the last trade' (board activity, tape-behind check); newest non-pending wins", () => {
  const ix = readFileSync(new URL("../lib/server/tradeIndexer.ts", import.meta.url), "utf8");
  // readTrades is oldest first: findLast = the newest non-pending row
  assert.equal((ix.match(/\{ limit: 20 \}\)\.findLast\(\(t\) => !t\.pending\)\?\.time/g) || []).length, 2);
});
