// 2026-12-07 audit lows + H1 re-measure: holder rewards partial on a failed read (L3), the Launchy creator scan resumes
// after a failed page (L4), board rows past the newest 30 (L2), the empty-chart launch fallback (L1), and the creator
// card / wallet pricing a non-major at its pool mid (H1: one whole $STARKPAD quoted into USDC read 22% under the page,
// measured after the STRK price fix: quote $0.000045 vs pool / terminal $0.0000575).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const WEB = new URL("../", import.meta.url).pathname;
const read = (p) => readFileSync(WEB + p, "utf8");
const CWD = mkdtempSync(path.join(tmpdir(), "sn-lows-")); // the local KV store the Launchy scan saves to lands here
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: CWD, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://127.0.0.1:9/rpc", KV_REST_API_URL: "", KV_REST_API_TOKEN: "" }, timeout: 60_000 }).trim().split("\n").at(-1));

test("L3: one unanswered read keeps the rewards that answered (readEach), and the answer says incomplete", () => {
  const r = run(`
const { readEach } = await import(${JSON.stringify(WEB + "lib/server/starknet/rewards.ts")});
const calls = Array.from({ length: 20 }, (_, i) => ({ method: "starknet_call", params: { i } }));
const batch = async () => { throw new Error("1 of 20 reads unanswered"); };
const one = async (m, p) => { if (p.i === 7) throw new Error("timeout"); return ["0x" + (p.i + 1).toString(16), "0x0"]; };
const out = await readEach(calls, batch, one);
const ok = await readEach(calls, async (c) => c.map(() => ["0x1", "0x0"]), one);
console.log(JSON.stringify({ n: out.length, missing: out.map((x, i) => (x === undefined ? i : -1)).filter((i) => i >= 0), kept: out.filter(Boolean).length, batchOk: ok.length }));
process.exit(0);
`);
  assert.deepEqual(r, { n: 20, missing: [7], kept: 19, batchOk: 20 });
  const R = read("lib/server/starknet/rewards.ts");
  assert.match(R, /res\.push\(\.\.\.\(await readEach<string\[\] \| null>\(calls\.slice\(i, i \+ HOLDER_BATCH\), batch, snRpc\)\)\)/); // batches of HOLDER_BATCH (launch-flow audit #5)
  assert.match(R, /\.\.\.\(unread \? \{ incomplete: true, unread \} : \{\}\)/);
  assert.match(R, /if \(v\.incomplete && holderMemo\.get\(holder\)\?\.p === p\) holderMemo\.delete\(holder\);/, "an incomplete answer is never cached");
  assert.doesNotMatch(R, /\.catch\(\(\) => \[\] as \(string\[\] \| null\)\[\]\)/);
});

test("L4: a refused page mid first pass keeps what was read; the next pass resumes there, not at the factory's first block", () => {
  const r = run(`
const { hash } = await import(${JSON.stringify(WEB + "node_modules/starknet/dist/index.mjs")});
const CREATED = BigInt(hash.getSelectorFromName("MemecoinCreated"));
// 3,000 launches, one per block from 16,052,267; 1000 per page; page 2 of the first pass is refused once
const FROM = 16052267, events = Array.from({ length: 3000 }, (_, i) => ({ block_number: FROM + i, data: ["0x" + (0x500 + (i % 3)).toString(16), "0x41", "0x42", "0x1", "0x0", "0x" + (0x10000 + i).toString(16)] }));
const HEAD = FROM + 3100;
let refuse = true; const asked = [];
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("http://127.0.0.1:9/")) return new Response("", { status: 404 });
  const b = JSON.parse(init.body);
  let result;
  if (b.method === "starknet_blockNumber") result = HEAD;
  else if (b.method === "starknet_getEvents") {
    const f = b.params.filter, lo = f.from_block.block_number, hi = f.to_block.block_number;
    const inRange = events.filter((e) => e.block_number >= lo && e.block_number <= hi);
    const start = f.continuation_token ? Number(f.continuation_token) : 0;
    asked.push(lo + ":" + start);
    if (start === 1000 && refuse) { refuse = false; return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: 63, message: "refused" } }), { status: 200 }); }
    result = { events: inRange.slice(start, start + 1000), ...(start + 1000 < inRange.length ? { continuation_token: String(start + 1000) } : {}) };
  } else return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: 20, message: "no" } }), { status: 200 });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }), { status: 200 });
};
const L = await import(${JSON.stringify(WEB + "lib/server/starknet/launchyCreators.ts")});
await L.refreshLaunchyCreators(1e15);
const mid = L.launchyTokensOf("0x500");
await L.refreshLaunchyCreators(2e15);
const end = L.launchyTokensOf("0x500");
console.log(JSON.stringify({ midN: mid.tokens.length, midComplete: mid.complete, endN: end.tokens.length, endComplete: end.complete, asked }));
process.exit(0);
`);
  assert.equal(r.midComplete, false, "the first pass failed: not complete");
  assert.ok(r.midN >= 300, `the rows read before the refused page are kept (${r.midN})`);
  assert.equal(r.endComplete, true);
  assert.equal(r.endN, 1000, "every launch of that creator, none twice");
  const second = r.asked.slice(r.asked.indexOf("16052267:1000") + 1);
  assert.ok(second.length && !second.includes("16052267:0"), `the second pass resumed past the first page (${second.join(", ")})`);
});

test("L2: launches past the board's live slice are rows with unknown numbers, never dropped", async () => {
  const { boardRows } = await import("../lib/starknet/boardRows.ts");
  const own = [{ token: "0x1", name: "A", symbol: "A", quoteSymbol: "STRK", createdAt: 2, live: null }];
  const older = [{ token: "0x01", symbol: "A", name: "A", createdAt: 2 }, { token: "0x31", symbol: "OLD", name: "Launch 31", createdAt: 1 }];
  const rows = boardRows([], own, [], 0.05, 1_000, older);
  assert.equal(rows.length, 2, "the live row is not duplicated by its older entry");
  const o = rows.find((x) => x.token === "0x31");
  assert.equal(o.source, "starkpad");
  for (const k of ["priceUsd", "ch24h", "volUsd", "liqUsd", "mcapUsd", "txns", "holders", "soldPct"]) assert.equal(o[k], null, `${k} unknown ("-")`);
  assert.equal(boardRows([], own, [], 0.05).length, 1, "callers without `older` are unchanged");
});

test("L1: a launch with no trades reads its launch record for the one flat candle whatever is known", () => {
  const C = read("lib/server/starknet/chart.ts");
  assert.match(C, /const ln = launch \?\? \(tm\?\.priceUsd \|\| tape\?\.priceUsd \? null : await getLaunch\(token\)\.catch\(\(\) => null\)\);/);
  assert.match(C, /\(ln \? \(await launchStatus\(ln\)\.catch\(\(\) => null\)\)\?\.priceUsd : 0\)/);
});

test("H1: non-majors are priced at their main pool's mid (the terminal's number), majors at their quote", () => {
  const T = read("lib/server/starknet/tokens.ts");
  assert.match(T, /if \(CORE_TOKENS\.some\(\(t\) => sameAddress\(t\.address, token\)\)\) return quoteUsd\(token, decimals\)\.catch\(\(\) => 0\);\n\s+const mid = await poolMidUsd\(token, decimals\)\.catch\(\(\) => 0\);\n\s+return mid > 0 \? mid : quoteUsd\(token, decimals\)\.catch\(\(\) => 0\);/);
  assert.match(T, /const usd = await marketUsd\(h\.address, h\.decimals\);/, "the wallet");
  assert.match(read("lib/server/starknet/creatorFees.ts"), /const px = \(await boxed\(marketUsd\(addr, decimals\), PRICE_MS, 0\)\) \|\|/, "the creator-fee card");
});
