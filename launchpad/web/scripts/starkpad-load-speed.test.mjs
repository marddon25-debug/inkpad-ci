// STARKPad home load pass (2026-12-08): the board answers at once after a restart (last build on disk, rebuilt behind),
// and Discover's first load carries no Tools / list-view / TEK-panel code.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`export async function resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; return n(s, c); }`));
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ROOT = new URL("../", import.meta.url);
const src = (p) => readFileSync(new URL(p, ROOT), "utf8");

// The snapshot module resolves its file from the working directory at load: run it in a scratch one.
const dir = mkdtempSync(path.join(tmpdir(), "sn-board-"));
const cwd = process.cwd();
process.chdir(dir);
const S = await import("../lib/server/starknet/boardSnapshot.ts");
process.chdir(cwd);
const FILE = path.join(dir, ".data", "sn-board-snapshot.json");

test("a saved board comes back with its real build time; an old or future one is not used", async () => {
  const at = Date.now();
  S.saveBoardSnapshot(at, { launches: [{ token: "0x1" }], stats: { count: 1 } });
  for (let i = 0; i < 100 && !existsSync(FILE); i++) await new Promise((r) => setTimeout(r, 10));
  const got = S.loadBoardSnapshot(at + 1_000);
  assert.equal(got?.at, at);
  assert.deepEqual(got?.v, { launches: [{ token: "0x1" }], stats: { count: 1 } });
  assert.equal(S.loadBoardSnapshot(at + S.SNAPSHOT_MAX_AGE_MS + 1), null, "past the max age the build is awaited");
  assert.equal(S.loadBoardSnapshot(at - 10 * 60_000), null, "a copy from the future is refused");
});

test("a broken file is ignored (the board works as before)", () => {
  mkdirSync(path.dirname(FILE), { recursive: true });
  writeFileSync(FILE, "{not json");
  assert.equal(S.loadBoardSnapshot(), null);
  writeFileSync(FILE, JSON.stringify({ at: Date.now(), v: null }));
  assert.equal(S.loadBoardSnapshot(), null);
});

test("the board route seeds from the snapshot and saves only a build that read our own list", () => {
  const r = src("app/api/starknet/launches/route.ts");
  assert.match(r, /let boardMemo: \{ at: number; v: unknown \} \| null = loadBoardSnapshot\(\);/);
  assert.match(r, /if \(!ownUnread\) saveBoardSnapshot\(boardMemo\.at, v\);/);
  // the stale copy is served at once and rebuilt behind it (unchanged SWR)
  assert.match(r, /if \(boardMemo && age >= 10_000\) void rebuild\(\)/);
});

test("Discover's first load: Tools, the list table and the TEK panel load when shown; the page needs only useBoard", () => {
  const p = src("app/(site)/starknet/page.tsx");
  assert.match(p, /const BulkBuy = dynamic\(\(\) => import\("@\/components\/starknet\/curve\/BulkBuy"\)/);
  assert.doesNotMatch(p, /^import \{ BulkBuy \}/m);
  assert.match(p, /import \{ useBoard \} from "@\/components\/starknet\/useBoard";/);
  const g = src("components/starknet/MarketGrid.tsx");
  assert.match(g, /const TerminalBoard = dynamic\(\(\) => import\("\.\/TerminalBoard"\)/);
  assert.match(g, /const TekSoonPanel = dynamic\(\(\) => import\("\.\/TekSoonPanel"\)/);
  assert.doesNotMatch(g, /^import \{ (TerminalBoard|TekSoonPanel) \}/m);
  // the hook polls the same URL EarlyFetch starts with the HTML (one request, picked up by the store)
  assert.match(src("components/starknet/useBoard.ts"), /\/api\/starknet\/launches\?live=1&r=\$\{refreshKey\}/);
  assert.match(src("app/(site)/starknet/layout.tsx"), /\/api\/starknet\/launches\?live=1&r=0/);
});
