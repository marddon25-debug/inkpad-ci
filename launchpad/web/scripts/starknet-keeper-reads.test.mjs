// snap12 audit L1 (the dividend keeper reads every holder's claimable per chunk, keeping the reads that answered) and
// L5 (the early-buy signer: which key signs, logged at boot by address only). Server modules run in a child process
// with sn-server-hook (server-only stubbed), as the other server tests do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }).trim().split("\n").at(-1));

test("readHolderClaims: 1,000 holders, one chunk's batch fails and one read never answers -> only that holder is missing", () => {
  const r = run(`
const K = await import(${JSON.stringify(WEB + "lib/server/starknet/keeper.ts")});
const calls = Array.from({ length: 1000 }, (_, i) => ({ method: "starknet_call", params: { i } }));
let batches = 0, singles = 0;
const batchFn = async (c) => { batches++; if (c.some((x) => x.params.i === 450)) throw new Error("2 of 200 reads unanswered"); return c.map((x) => ["0x" + x.params.i.toString(16), "0x0"]); };
const one = async (_m, p) => { singles++; if (p.i === 451) throw new Error("timeout"); return ["0x" + p.i.toString(16), "0x0"]; };
const res = await K.readHolderClaims(calls, batchFn, one);
console.log(JSON.stringify({ n: res.length, missing: res.map((x, i) => (x === undefined ? i : -1)).filter((i) => i >= 0), at999: res[999], batches, singles }));`);
  assert.equal(r.n, 1000);
  assert.deepEqual(r.missing, [451]); // was: the whole launch ([] for every holder)
  assert.deepEqual(r.at999, ["0x3e7", "0x0"]);
  assert.equal(r.batches, 5); // chunks of 200
  assert.equal(r.singles, 200); // only the failed chunk is re-read one by one
});

test("keeper source: holder reads go through readHolderClaims (no all-or-nothing batch().catch(() => []))", () => {
  const k = readFileSync(new URL("../lib/server/starknet/keeper.ts", import.meta.url), "utf8");
  assert.match(k, /await readHolderClaims<string\[\] \| null>\(scan\.holders\.map/);
  assert.doesNotMatch(k, /batch<string\[\] \| null>\(scan\.holders/);
});

test("earlySignerInfo: the source variable and the ADDRESS only, same order as earlyBuy.ts; boot log wired", () => {
  const key = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // Hardhat test key #0
  const addr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const r = run(`
const B = await import(${JSON.stringify(WEB + "lib/server/starknet/earlySignerBoot.ts")});
console.log(JSON.stringify({
  own: B.earlySignerInfo({ STARKPAD_EARLY_SIGNER_KEY: "0x${key}", ALLOC_SIGNER_KEY: "0x${"1".repeat(64)}" }, "${addr}"),
  fallback: B.earlySignerInfo({ ALLOC_SIGNER_KEY: "${key}" }, "0x0000000000000000000000000000000000000001"),
  none: B.earlySignerInfo({}, "${addr}"),
  junk: B.earlySignerInfo({ STARKPAD_EARLY_SIGNER_KEY: "nope" }, "${addr}"),
}));`);
  assert.deepEqual(r.own, { source: "STARKPAD_EARLY_SIGNER_KEY", address: addr, matches: true });
  assert.deepEqual(r.fallback, { source: "ALLOC_SIGNER_KEY", address: addr, matches: false });
  assert.equal(r.none, null);
  assert.equal(r.junk, null);
  assert.ok(!JSON.stringify(r).includes(key), "never the key");
  const boot = readFileSync(new URL("../lib/server/starknet/earlySignerBoot.ts", import.meta.url), "utf8");
  assert.doesNotMatch(boot, /^import "server-only"/m); // instrumentation.ts loads it
  assert.match(readFileSync(new URL("../instrumentation.ts", import.meta.url), "utf8"), /bootEarlySignerLog\(\);/);
});
