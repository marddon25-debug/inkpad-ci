// A network blip on a cold server (u92 staging 2026-12-14: several providers "fetch failed", DNS down): STRK -> STARKPAD
// answered 400 "that address is not a Starknet token" three times, and the failure was remembered. Pinned:
// - a metadata read that no node answered, or answered with garbage, is a retryable 503 and is NEVER remembered;
//   the same token reads normally the moment the network is back;
// - only the chain's proof (contract not found, no decimals entry point, a revert, out-of-range decimals) is a 400,
//   remembered (a missing contract briefly: a lagging node says so for a token deployed seconds ago);
// - STRK, USDC, every launch quote and $STARKPAD resolve with no chain read; a STARKPad launch resolves from its own
//   record when the chain can't be read;
// - the swap rescue plans once more on that 503 (transient), and the terminal's "not a token" needs the same proof.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://rpc.test/" } }).trim().split("\n").at(-1));
const M = (f) => JSON.stringify(WEB + f);

test("blip: no node answers -> 503 (retryable), nothing remembered; back online -> the token reads", () => {
  const r = run(`
const T = await import(${M("lib/server/starknet/tokens.ts")});
const R = await import(${M("lib/server/starknet/swapRescue.ts")});
const tok = "0x" + "7".repeat(63);
let mode = "down", calls = 0;
const felt = (s) => "0x" + Buffer.from(s).toString("hex");
globalThis.fetch = async (u, init) => {
  calls++;
  if (mode === "down") throw new TypeError("fetch failed");
  const b = JSON.parse(init.body);
  if (mode === "garbled") return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: [] }), { status: 200 });
  if (mode === "internal") return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: -32603, message: "Internal error" } }), { status: 200 });
  const sel = b.params.request.entry_point_selector;
  const { hash } = await import("starknet");
  const r = sel === hash.getSelectorFromName("decimals") ? ["0x12"] : sel === hash.getSelectorFromName("symbol") ? [felt("ABC")] : [felt("Abc Token")];
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: r }), { status: 200 });
};
const noLaunch = { launch: async () => null };
const err = (p) => p.then((v) => ({ ok: v.symbol }), (e) => ({ status: e.status, msg: e.message, transient: R.isTransientQuoteError(e) }));
const down = await err(T.tokenMeta(tok, noLaunch));
mode = "garbled"; const garbled = await err(T.tokenMeta(tok, noLaunch));
mode = "internal"; const internal = await err(T.tokenMeta(tok, noLaunch));
mode = "up"; const up = await err(T.tokenMeta(tok, noLaunch));
// known tokens: no chain read at all
mode = "down"; const before = calls;
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", STARKPAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const known = [];
for (const a of [STRK, USDC, STARKPAD]) known.push((await T.tokenMeta(a)).symbol);
const knownCalls = calls - before;
// an own launch while the chain can't be read: from its record
const launch = await err(T.tokenMeta("0x" + "5".repeat(63), { launch: async () => ({ symbol: "PADL", name: "Pad Launch" }) }));
console.log(JSON.stringify({ down, garbled, internal, up, known, knownCalls, launch }));
process.exit(0);`);
  for (const k of ["down", "garbled", "internal"]) {
    assert.equal(r[k].status, 503, `${k}: retryable 503, got ${JSON.stringify(r[k])}`);
    assert.doesNotMatch(r[k].msg, /not a Starknet token/, k);
    assert.equal(r[k].transient, true, `${k}: the swap rescue plans once more`);
  }
  assert.deepEqual(r.up, { ok: "ABC" }, "nothing was remembered: the token reads the moment the network is back");
  assert.deepEqual(r.known, ["STRK", "USDC", "STARKPAD"]);
  assert.equal(r.knownCalls, 0, "known tokens need no chain read");
  assert.deepEqual(r.launch, { ok: "PADL" });
});

test("proof only: a missing contract / no decimals / bad decimals is a 400 and remembered; other codes are not proof", () => {
  const r = run(`
const T = await import(${M("lib/server/starknet/tokens.ts")});
const { StarknetRpcError } = await import(${M("lib/server/starknet/rpc.ts")});
const P = (code, msg = "x") => T.snNotTokenProof(new StarknetRpcError(code, msg));
const proofs = { notFound: P(20), noEntry: P(21), contractErr: P(40), badDec: P(0, "bad decimals"), blockNotFound: P(24), internal: P(-32603), plain: T.snNotTokenProof(new TypeError("fetch failed")), status503: T.snNotTokenProof(Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503 })) };
let calls = 0;
globalThis.fetch = async (u, init) => { calls++; const b = JSON.parse(init.body); return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: 40, message: "Contract error" } }), { status: 200 }); };
const a = "0x" + "9".repeat(63);
const e1 = await T.tokenMeta(a, { launch: async () => null }).catch((e) => e.status);
const c1 = calls;
const e2 = await T.tokenMeta(a, { launch: async () => null }).catch((e) => e.status);
console.log(JSON.stringify({ proofs, e1, e2, cachedCalls: calls - c1 }));
process.exit(0);`);
  assert.deepEqual(r.proofs, { notFound: 60_000, noEntry: 600_000, contractErr: 600_000, badDec: 600_000, blockNotFound: 0, internal: 0, plain: 0, status503: 0 });
  assert.equal(r.e1, 400);
  assert.equal(r.e2, 400);
  assert.equal(r.cachedCalls, 0, "the chain's proof is remembered");
});

test("terminal: 'not a Starknet token' needs the same proof", () => {
  const src = readFileSync(WEB + "lib/server/terminal.ts", "utf8");
  const fn = src.slice(src.indexOf("async function notAToken"), src.indexOf("const WINDOWS ="));
  assert.match(fn, /return snNotTokenProof\(e\) > 0;/);
});
