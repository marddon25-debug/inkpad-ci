// 2026-12-07 owner report: 21 of our 26 launches showed "-" for volume / txns / holders on the board (only a VISITED
// token's market was ever read), and launches past the newest 30 had no card at all.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("our Starknet launches are followed indexer streams, quiet ones re-read every ~2 min, staggered", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  const seed = ix.slice(ix.indexOf("async function seedOurs"), ix.indexOf("export function snStoredActivity"));
  assert.match(seed, /snSeedOurs\(\(\(await timeBox\(launchIndex\(\), 30_000\)\) \?\? \[\]\)\.map\(\(e\) => e\.token\)\)/);
  assert.match(seed, /ensureStream\("term", "starknet", tok, \{ ours: true \}\)/);
  assert.doesNotMatch(seed, /viewed: true/, "seeding never marks a token hot");
  assert.match(seed, /tokens\.slice\(0, SN_OURS_MAX\)/);
  assert.match(ix, /export const SN_OURS_MAX = 500;/);
  assert.match(ix, /export const SN_OURS_EVERY_MS = 120_000;/);
  assert.match(ix, /st\.chain === "starknet" && st\.ours && !snNext && !hot \? SN_OURS_EVERY_MS \+ Math\.floor\(Math\.random\(\) \* 30_000\) : 0/);
  // still the background lane (rpc.ts BG_MAX), never a person's slot
  assert.match(ix, /void snBackground\(\(\) => runStream\(st\)\)/);
});

test("stored activity: unknown (null) without a full snapshot, never 0", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  const f = ix.slice(ix.indexOf("export function snStoredActivity"), ix.indexOf("// ── answers"));
  assert.match(f, /if \(!d \|\| d\.partial \|\| !d\.stats\) return null;/);
  assert.match(f, /trades24h: n\(s\.buys\?\.h24\) \+ n\(s\.sells\?\.h24\)/);
  assert.match(f, /vol24Usd: n\(s\.vol\?\.h24\)/);
  assert.match(f, /holders: d\.holders\?\.status === "ok"[^\n]+: null,/);
});

test("the board: every launch (up to 500) gets a card; the newest 40 read on chain, the rest from the sweeps' last reads", () => {
  const r = read("app/api/starknet/launches/route.ts");
  assert.match(r, /listLaunches\(SN_OURS_MAX\)/);
  assert.doesNotMatch(r, /listLaunches\(30\)/);
  assert.match(r, /const FULL_READS = 40;/);
  assert.match(r, /snSeedOurs\(all\.map\(\(l\) => l\.token\)\)/);
  assert.match(r, /restOf\.map\(\(l\) => \{ const lock = lpLockPeek\(l\); return \{ \.\.\.l, live: launchStatusPeek\(l\.token\), lpLock: lock, activity: lock === "not-effective" \? null : activityOf\(l\.token\) \}; \}\)/);
  assert.match(r, /older: index\.slice\(SN_OURS_MAX\)/);
  // activity: the market cache, else the indexer's stored snapshot, else null
  assert.match(r, /if \(!m\) return stored;/);
  assert.match(r, /holders: stored\?\.holders \?\? null/);
  // peeks never read the chain
  assert.match(read("lib/server/starknet/tape.ts"), /export const launchStatusPeek = \(token: string\): LaunchStatus \| null => statusCache\.get\(token\)\?\.v \?\? null;/);
  assert.match(read("lib/server/starknet/lpLock.ts"), /return S\.memo\.get\(l\.token\)\?\.v \?\? "unknown";/);
});

test("boardRows: a launch's stored holders reach the card; no activity stays unknown", async () => {
  const src = read("lib/starknet/boardRows.ts");
  assert.match(src, /holders: l\.activity\?\.holders \?\? null,/);
  assert.match(src, /volUsd: l\.activity \? l\.activity\.vol24Usd : null/);
});

test("snStoredActivity on a real store: a full snapshot gives 24h trades/volume/holders + last trade; partial or none is null", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const WEB = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "board-ours-"));
  const probe = `
    const S = await import(${JSON.stringify(WEB + "lib/server/tradeStore.ts")});
    const I = await import(${JSON.stringify(WEB + "lib/server/tradeIndexer.ts")});
    const { feltHex } = await import(${JSON.stringify(WEB + "lib/terminalGt.ts")});
    const A = "0x0abc", B = "0x0def", C = "0x0123";
    const z = (h24) => ({ m5: 0, h1: 0, h6: 0, h24 });
    const seeded = I.snSeedOurs([A, B, "nope"]);
    const ida = S.streamId("term", "starknet", feltHex(A)), idb = S.streamId("term", "starknet", feltHex(B));
    S.snapPut(ida, { partial: false, stats: { priceUsd: 1, vol: z(1234.5), buys: z(7), sells: z(3), change: z(0) }, holders: { status: "ok", count: 42 } });
    S.snapPut(idb, { partial: true, stats: { vol: z(9), buys: z(1), sells: z(0) } });
    const ours = S.ensureStream("term", "starknet", feltHex(A)).ours;
    console.log(JSON.stringify({ a: I.snStoredActivity(A), b: I.snStoredActivity(B), c: I.snStoredActivity(C), seeded, ours }));
  `;
  try {
    const out = execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], {
      cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", TRADE_STORE_PATH: join(dir, "t.sqlite"), TRADE_INDEXER: "on" }, stdio: ["ignore", "pipe", "pipe"],
    });
    const r = JSON.parse(out.trim().split("\n").pop());
    assert.deepEqual(r.a, { lastTradeAt: null, trades24h: 10, vol24Usd: 1234.5, holders: 42 });
    assert.equal(r.b, null, "a partial snapshot is unknown");
    assert.equal(r.c, null, "no snapshot is unknown");
    assert.equal(r.seeded, 2, "a bad address is skipped");
    assert.equal(r.ours, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
