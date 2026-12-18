// Every per-transaction statement of the trade store reads through (s, tx), never the whole stream (2026-12-17: a
// 221k-trade stream scanned per appended row froze the site ~14 s a batch).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
const src = fs.readFileSync(new URL("../lib/server/tradeStore.ts", import.meta.url), "utf8");
const ddl = src.match(/CREATE TABLE IF NOT EXISTS trades \([\s\S]*?CREATE INDEX IF NOT EXISTS trades_sttx[^;]*;/)[0];
test("statements that name a transaction use trades_stx on a database without statistics", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(ddl);
  const sql = [...src.matchAll(/q\("((?:SELECT|DELETE)[^"]*\btx (?:=|IN)[^"]*)"\)/g)].map((m) => m[1]);
  assert.ok(sql.length >= 4, `found ${sql.length}`);
  for (const x of sql) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + x).all(...Array(x.split("?").length - 1).fill("a")).map((r) => r.detail).join(" / ");
    assert.match(plan, /INDEX trades_stx \(s=\? AND tx=\?\)/, x);
  }
});
