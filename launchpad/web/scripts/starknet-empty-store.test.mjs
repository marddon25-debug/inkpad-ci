// Live regression 2026-12-06: self-hosted with a fresh file store (LOCAL_KV=1), the store answered "no index" and the
// board claimed no own launches while the chain had them. Now an empty index waits once for the chain's launches
// (verified by the listing's own checks, JOB via LEGACY_LISTED) to be written into the store, then reads them back,
// with their launch block's time. Replayed from recorded mainnet answers (scripts/fixtures/starknet-chain-launches-rpc.json,
// re-recorded 2026-12-07 at block ~19.1M).
// Audit 2026-12-07 H1: the fee locker emits Launched, never Registered, so the self-heal found 3 of 24 launches (no
// BOAR, QI, SWOLF, NED, AUREXIS...). It now scans both events: all 24, NED included under its fee-off waiver (M2).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));

const PROBE = `
const rpc = JSON.parse((await import("node:fs")).readFileSync(${JSON.stringify(WEB + "scripts/fixtures/starknet-chain-launches-rpc.json")}, "utf8"));
const answer = (q) => { const k = q.method + " " + JSON.stringify(q.params); if (!(k in rpc)) return { jsonrpc: "2.0", id: q.id, error: { code: -32000, message: "unrecorded " + q.method } }; return { jsonrpc: "2.0", id: q.id, result: rpc[k] }; };
globalThis.fetch = async (url, init) => { if (!/^\\{/.test(String(init?.body ?? "").trim()) && !/^\\[/.test(String(init?.body ?? "").trim())) return new Response("offline", { status: 503 }); const b = JSON.parse(init?.body ?? "null"); const out = Array.isArray(b) ? b.map(answer) : answer(b); return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } }); };
const L = await import(${JSON.stringify(WEB + "lib/server/starknet/launches.ts")});
const idx = await L.launchIndex();
const list = await L.listLaunches(30);
console.log(JSON.stringify({ idx: idx.map((e) => e.symbol), list: list.map((l) => [l.symbol, l.createdAt, l.feeRule?.source ?? null, l.token]), source: L.indexSource }));`;

test("an empty but readable store never reads as 'no launches' while the chain has some; the list is written back", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sn-empty-store-"));
  try {
    // the live fee recipient (public: v2.json platformRecipient), so the supply-share rule is ON as on the live server
    const env = { ...process.env, NODE_ENV: "production", LOCAL_KV: "1", CACHE_WARMER: "off", STARKPAD_FEE_RECIPIENT: "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5" };
    delete env.KV_REST_API_URL; delete env.KV_REST_API_TOKEN; delete env.STARKNET_RPC_URL;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE], { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
    const out = JSON.parse(raw.trim().split("\n").pop());
    assert.equal(out.idx.length, 24, "every launch on chain: 21 fee-locker launches + 3 older ones");
    for (const s of ["STONKS", "JOB", "TONYSTARK", "BOAR", "AUREXIS", "SWOLF", "QI", "NED"]) assert.ok(out.idx.includes(s), s);
    assert.equal(out.source, "store");
    assert.deepEqual(out.list.slice(-3).map((x) => x[0]), ["STONKS", "JOB", "TONYSTARK"], "newest first by launch time");
    for (let i = 1; i < out.list.length; i++) assert.ok(out.list[i - 1][1] >= out.list[i][1], "newest first");
    assert.ok(out.list.every((x) => x[1] < Date.parse("2026-12-07T00:00:00Z")), "createdAt is the launch block's time, not the read's");
    // NED (fee-locker id 3) was launched while STARKPad's fee was off: listed under that rule, recorded as such
    const ned = out.list.find((x) => x[3] === "0x06ec805068ff2254805bdde46e1e7d1f431e27d3d4e3e090de41a2bcefab7fbc");
    assert.equal(ned?.[2], "fee-off");
    const files = readdirSync(path.join(dir, ".data"));
    assert.ok(files.some((f) => f.startsWith("starknet:launches:index:v2")), "the index was written back");
    assert.equal(files.filter((f) => f.startsWith("starknet:launch:v2:")).length, 24, "one record per launch");
    assert.ok(files.some((f) => f.startsWith("starknet:launches:chainscan:v2")), "the scan state moved to a new key (v1's saved head skipped the missed range)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
