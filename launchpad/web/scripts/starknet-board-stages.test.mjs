// 2026-12-07 outage: the STARKPad board build never settled (GET ?live=1 / ?summary=1 hung 60 s+) and pinned every
// reader. Every part of buildBoard now has its own deadline with a safe fallback, and a stalled read is named in the log.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { stages } = await import("../lib/server/stageDeadline.ts");
const never = new Promise(() => {});

test("a part that never settles answers its fallback on time and stays named as pending", async () => {
  const sg = stages();
  const t0 = Date.now();
  const v = await sg.part("lpLockOf", never, 50, "unknown");
  assert.equal(v, "unknown");
  assert.ok(Date.now() - t0 < 1_000);
  assert.deepEqual(sg.pending(), ["lpLockOf"]);
  assert.deepEqual(sg.late(), ["lpLockOf"]);
});

test("an answer or a rejection passes through unchanged, and is no longer pending", async () => {
  const sg = stages();
  assert.equal(await sg.part("quoteUsd", Promise.resolve(0.05), 1_000, 0), 0.05);
  await assert.rejects(sg.part("launchIndex", Promise.reject(new Error("store down")), 1_000, null), /store down/);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sg.pending(), []);
  assert.deepEqual(sg.late(), []);
});

test("an Infinity or NaN deadline never becomes setTimeout(Infinity)", async () => {
  const sg = stages();
  assert.equal(await sg.part("x", never, Infinity, "fb"), "fb");
  assert.equal(await sg.part("y", never, NaN, "fb"), "fb");
});

test("buildBoard: every read goes through a stage deadline with a safe fallback", () => {
  const r = readFileSync(new URL("../app/api/starknet/launches/route.ts", import.meta.url), "utf8");
  const b = r.slice(r.indexOf("async function buildBoard"), r.indexOf("const v = {", r.indexOf("async function buildBoard")));
  for (const name of ["launchIndex", "listLaunches", "externalTokens", "vettedMap"]) assert.ok(b.includes(`"${name}"`), name);
  assert.match(b, /sg\.part\("getLaunch", getLaunch\(t\)\.catch\(\(\) => null\), PART_MS, null\)/);
  assert.match(b, /sg\.part\("launchStatus", launchStatus\(l\), PART_MS, null\)/);
  // a late lock read is "unknown" (shown "-"), never "locked"
  assert.match(b, /sg\.part\("lpLockOf", lpLockOf\(l\), PART_MS, "unknown" as const\)/);
  for (const [n, f] of [["quoteUsd", "0"], ["v2Live", "false"], ["v6Live", "false"], ["v7Live", "false"]]) assert.ok(b.includes(`sg.part("${n}", ${n === "quoteUsd" ? "quoteUsd(STRK.address, 18)" : n + "()"}.catch(() => ${f}), PART_MS, ${f})`), n);
  // a late own list is a 503 (ownUnread), never an empty board passed off as real
  assert.match(b, /x === LATE \? Promise\.reject\(Object\.assign\(new Error\("the launch list is slow to load - try again"\), \{ status: 503, expose: true \}\)\)/);
  assert.match(b, /console\.warn\("\[board\] build still waiting on"/);
  // the parts' deadlines fit inside the whole build's (5 sequential stages)
  const part = Number(/const PART_MS = ([\d_]+)/.exec(r)[1].replace(/_/g, ""));
  const all = Number(/const BOARD_BUILD_MS = ([\d_]+)/.exec(r)[1].replace(/_/g, ""));
  assert.ok(part * 5 < all, `${part} x 5 < ${all}`);
});
