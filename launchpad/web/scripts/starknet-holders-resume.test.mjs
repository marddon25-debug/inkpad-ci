// 2026-12-07 audit M2: a token past 20,000 Transfer events never got a correct holder count. The first settled scan
// stopped on its budget, saved nothing, and every rescan re-read the same oldest 20 pages (count frozen, shown as
// final). Now each pass saves through its last whole block and the next continues; `complete` stays false until the
// head is reached, and the holders API says "partial" meanwhile.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const WEB = new URL("../", import.meta.url).pathname;
const CWD = mkdtempSync(path.join(tmpdir(), "sn-holders-")); // the local KV store (if touched) lands here, not in the app
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: CWD, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://stub.invalid/rpc" } }).trim().split("\n").at(-1));

// 15,000 mints to fresh addresses, then the first 10,000 send their unit to 0xdead: 5,001 true holders.
// `withBlocks`: 7 events per block (a block split across pages is the case that must not double count); the stub
// honours from_block / to_block and pages by an index into the filtered events, as a node does.
const probe = (withBlocks) => `
const TRANSFER = "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
const events = [];
for (let i = 0; i < 15000; i++) events.push({ keys: [TRANSFER, "0x0", "0x" + (0x1000 + i).toString(16)], data: ["0x1", "0x0"] });
for (let i = 0; i < 10000; i++) events.push({ keys: [TRANSFER, "0x" + (0x1000 + i).toString(16), "0xdead"], data: ["0x1", "0x0"] });
${withBlocks ? "events.forEach((e, i) => { e.block_number = 100 + Math.floor(i / 7); });" : ""}
const HEAD = ${withBlocks ? "100 + Math.ceil(25000 / 7) + 20" : "1000"};
let pages = 0;
globalThis.fetch = async (url, init) => {
  const b = JSON.parse(init.body);
  let result;
  if (b.method === "starknet_blockNumber") result = HEAD;
  else if (b.method === "starknet_getEvents") {
    pages++;
    const f = b.params.filter, lo = f.from_block.block_number, hi = f.to_block.block_number;
    const inRange = ${withBlocks ? "events.filter((e) => e.block_number >= lo && e.block_number <= hi)" : "events"};
    const start = f.continuation_token ? Number(f.continuation_token) : 0;
    const page = inRange.slice(start, start + 1000);
    result = { events: page, ...(start + 1000 < inRange.length ? { continuation_token: String(start + 1000) } : {}) };
  } else throw new Error("unexpected " + b.method);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }), { status: 200 });
};
const { scanHolders } = await import(${JSON.stringify(WEB + "lib/server/starknet/tokens.ts")});
const runs = [];
for (let i = 0; i < 4; i++) { const p0 = pages; const r = await scanHolders("0x1234", ${withBlocks ? 100 : 1}); runs.push({ count: r.count, complete: r.complete, events: r.events, pages: pages - p0 }); }
console.log(JSON.stringify(runs));
`;

test("a token past 20,000 transfers: each pass continues the last, the count is final only at the head", () => {
  const runs = run(probe(true));
  assert.equal(runs[0].complete, false, "the first pass stops on its budget and says so");
  assert.ok(runs[0].pages <= 21, `first pass read ${runs[0].pages} pages`);
  assert.equal(runs[1].complete, true, "the second pass continues from the saved block and reaches the head");
  assert.ok(runs[1].pages <= 7, `second pass re-read only the rest (${runs[1].pages} pages), not the first 20`);
  assert.equal(runs[1].count, 5001, "every transfer counted once (a block split across pages is not double counted)");
  assert.equal(runs[1].events, 25000);
  assert.deepEqual(runs[3], { count: 5001, complete: true, events: 25000, pages: 1 }, "settled: later passes read only the head range");
});

test("the audit repro's events (no block numbers) are still counted right, never frozen on the oldest 20k", () => {
  const runs = run(probe(false));
  assert.equal(runs.at(-1).count, 5001);
  assert.equal(runs.at(-1).complete, true);
});

test("the holders API answers a still-scanning token as partial, never cached as final", () => {
  const R = readFileSync(WEB + "app/api/starknet/holders/route.ts", "utf8");
  assert.match(R, /status: s\.complete \? "ok" : "partial"/);
  assert.match(R, /=== "partial" \? "no-store"/);
});
