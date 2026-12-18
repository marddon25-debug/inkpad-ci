// One Starknet transaction is stored and shown once, whichever spelling of its hash a reader used ("0x0756…" from the
// watch, "0x756…" from the stream's own read). 2026-12-09: both were stored, so the tape showed double amounts.
// Run: node --experimental-strip-types --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test scripts/sn-tx-spelling.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (code) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sn-tx-"));
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--conditions=react-server", "--import", "./scripts/sn-server-register.mjs", "--input-type=module", "-e", code],
    { cwd: WEB, encoding: "utf8", env: { ...process.env, LOCAL_KV: "1", TRADE_STORE_PATH: path.join(dir, "t.sqlite") } });
  assert.equal(r.status, 0, r.stderr.slice(-1500));
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
};

test("the two spellings of one hash are one row; other chains are untouched", () => {
  const out = run(`
    const S = await import("./lib/server/tradeStore.ts");
    const id = "term|starknet|0xabc", evm = "term|base|0xabc";
    const row = (tx, usd) => ({ tx, li: -1, side: "buy", t: 1000, b: 0, amt: "1597776", j: { time: 1000, side: "buy", tokenAmount: 1597776, valueUsd: usd, txHash: tx, pool: "p", trader: "0x078a" } });
    const a = S.appendTrades(id, [row("0x0756d9198293c2d0", 32.54)]);
    const b = S.appendTrades(id, [row("0x756d9198293c2d0", 32.79)]);
    const c = S.appendTrades(id, [row("0x0000756D9198293C2D0", 33)]);
    const e = S.appendTrades(evm, [row("0x0756d9198293c2d0", 1), row("0x756d9198293c2d0", 1)]);
    console.log(JSON.stringify({ a, b, c, e, rows: S.readTrades(id), evm: S.readTrades(evm).length, sp: [S.snTxSpelling("0x0"), S.snTxSpelling("0x00Ab"), S.snTxSpelling("0xab"), S.snTxSpelling("")] }));
  `);
  assert.deepEqual([out.a, out.b, out.c], [1, 0, 0]);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].valueUsd, 32.54);
  assert.equal(out.e, 2, "an EVM hash is a string: its leading zero is part of it");
  assert.equal(out.evm, 2);
  assert.deepEqual(out.sp, ["0x0", "0xab", "0xab", ""]);
});

test("rows already stored twice are read once; legs, wallets and pending rows stay apart", () => {
  const out = run(`
    const S = await import("./lib/server/tradeStore.ts");
    const id = "term|starknet|0xdef";
    const j = (tx, o = {}) => ({ time: 1000, side: "buy", tokenAmount: 5, valueUsd: 1, txHash: tx, pool: "p1", trader: "0x1", ...o });
    const rows = [j("0x0aa"), j("0xaa"), j("0xaa", { pool: "p2" }), j("0x0aa", { trader: "0x2" }), j("0x0aa", { pending: true }), j("0xbb"), j("0x0bb", { side: "sell" })];
    const once = S.snOnce(id, rows);
    console.log(JSON.stringify({ n: once.length, hashes: once.map((x) => x.txHash), other: S.snOnce("term|base|0x1", rows).length }));
  `);
  assert.equal(out.n, 6);
  assert.ok(out.hashes.every((h) => !/^0x0./.test(h)), "one spelling out");
  assert.equal(out.other, 7);
});

test("a pending row settles under either spelling", () => {
  const out = run(`
    const S = await import("./lib/server/tradeStore.ts");
    const id = "term|starknet|0x123";
    S.appendTrades(id, [{ tx: "0x0cc", li: -1, side: "buy", t: 1000, b: 0, amt: "1", j: { time: 1000, side: "buy", tokenAmount: 1, txHash: "0x0cc", pending: true } }]);
    const n = S.settlePendingTx(id, "0x00cc", true);
    console.log(JSON.stringify({ n, pending: S.readTrades(id)[0].pending ?? null, left: S.pendingTxs(id) }));
  `);
  assert.equal(out.n, 1);
  assert.equal(out.pending, null);
  assert.deepEqual(out.left, []);
});

test("wiring: append, both reads and the settle go through the one spelling", () => {
  const s = readFileSync(path.join(WEB, "lib/server/tradeStore.ts"), "utf8");
  assert.match(s, /const tx = snStream\(id\) \? snTxSpelling\(r\.tx\)/);
  assert.equal((s.match(/snOnce\(id, out, lis\)/g) || []).length, 2);
  // both spellings in one indexed lookup (2026-12-17: IN (?, ?) on trades_stx; was (tx = ? OR tx = ?))
  assert.match(s, /tx IN \(\?, \?\)"\)\.all\(id, t, snStream\(id\) \? snTxSpelling\(t\) : t\)/);
});
