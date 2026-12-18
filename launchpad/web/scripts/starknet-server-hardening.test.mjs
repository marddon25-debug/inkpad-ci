// STARKPad's server side, offline: launch registration against REAL mainnet receipts (recorded in
// fixtures/starknet-launch-rpc.json: STONKS v2 taxed, WPL v1, JOB taxed without the extension) and
// hand-made variants of them, the launch store's failure handling, input validation, the fee
// config, caller buckets, signature checks against busy nodes, and the balances read's cost.
// The fork proof of the pre-minted-position rug (old code listed it at 85.99% "pooled") is
// reproduced here as a receipt variant.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

// Local, throwaway store (never the production KV), and the public-node path for RPC.
const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/starknet-launch-rpc.json", import.meta.url), "utf8"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-harden-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: "" });
delete process.env.VERCEL;
process.chdir(TMP);
const DATA = path.join(TMP, ".data");

// Mocked network: JSON-RPC answered from the fixture (+ per-test overrides), prices fixed.
const rpc = new Map(Object.entries(FIX));
const calls = [];
let rpcHook = null;
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init) => {
  if (init?.body && /^\s*\{/.test(String(init.body))) {
    const j = JSON.parse(init.body);
    const key = `${j.method} ${JSON.stringify(j.params)}`;
    calls.push({ url: String(url), method: j.method, params: j.params });
    if (rpcHook) { const r = rpcHook(j, String(url)); if (r) return r; }
    if (rpc.has(key)) return json({ jsonrpc: "2.0", id: j.id, result: rpc.get(key) });
    if (j.method === "starknet_getTransactionReceipt") return json({ jsonrpc: "2.0", id: j.id, error: { code: 29, message: "Transaction hash not found" } });
    return json({ jsonrpc: "2.0", id: j.id, error: { code: 40, message: "Contract error" } });
  }
  if (/avnu\.fi\/swap\/v3\/quotes/.test(String(url))) return json([{ buyAmount: "0x16b48" }]); // STRK = $0.093
  return new Response("not here", { status: 404 });
};

const C = await import("../lib/starknet/constants.ts");
const V2 = (await import("../lib/starknet/v2.ts")).V2;
const L = await import("../lib/server/starknet/launch.ts");
const LS = await import("../lib/server/starknet/launches.ts");
const F = await import("../lib/server/starknet/fees.ts");
const A = await import("../lib/server/apiError.ts");
const CV = await import("../lib/server/communityVerify.ts");
const T = await import("../lib/server/starknet/tokens.ts");
const RW = await import("../lib/server/starknet/rewards.ts");
const { hash } = (await import("node:module")).createRequire(import.meta.url)("starknet");

const STONKS = "0x02b5cb1c4631d29a1c42844a56da42b06d05589337f0b0192a0b83a5d149eae0";
const WPL = "0x066cfaea9e9eed95783ed1c78169474769d5b52e98edb614742d45cee4fbef2a";
const JOB = "0x0435c1a184ae9c364bee655e1352d7055fa0ef719432e48dce25dd5929bb2c7c";
const rcKey = (h) => `starknet_getTransactionReceipt {"transaction_hash":"${h}"}`;
const txKey = (h) => `starknet_getTransactionByHash {"transaction_hash":"${h}"}`;
const sel = (n) => BigInt(hash.getSelectorFromName(n));
const same = (a, b) => BigInt(a) === BigInt(b);
/** A variant of a real launch receipt under a new hash (same sender). */
function variant(fromHash, newHash, edit) {
  const rc = structuredClone(rpc.get(rcKey(fromHash)));
  edit(rc.events);
  rpc.set(rcKey(newHash), rc);
  rpc.set(txKey(newHash), rpc.get(txKey(fromHash)));
  return newHash;
}
const later = (ms) => { const real = Date.now; Date.now = () => real() + ms; return () => { Date.now = real; }; };
const readJson = (key) => JSON.parse(fs.readFileSync(path.join(DATA, `${key}.json`), "utf8"));
const INDEX = "starknet:launches:index:v2";
/** A canonical address (as stored: 64 hex digits) made of one digit. */
const addr = (d) => "0x00" + d.repeat(62);
const tokenOf = (h) => { const e = rpc.get(rcKey(h)).events.find((x) => same(x.from_address, C.UDC)); return "0x" + BigInt(e.data[0]).toString(16).padStart(64, "0"); };

// --- attacks first: the real tokens must not be listed yet ---------------------------------

test("a decoy ContractDeployed (not from the UDC) can't stand in for the real token's settings", async () => {
  const h = variant(STONKS, "0xdec0", (ev) => {
    const i = ev.findIndex((e) => same(e.from_address, C.UDC) && BigInt(e.keys[0]) === sel("ContractDeployed"));
    const decoy = { ...structuredClone(ev[i]), from_address: "0x0123456789abcdef" };
    // The REAL deploy trusts an attacker's "router"; the decoy carries the clean settings.
    const d = ev[i].data;
    let k = 5;
    k += Number(BigInt(d[k])) + 3; // name
    k += Number(BigInt(d[k])) + 3; // symbol
    k += 2; // supply
    d[k + 5] = "0x666"; // creator, reward, locker, core, positions, ROUTER
    ev.splice(i, 0, decoy);
  });
  await assert.rejects(LS.registerLaunch(h), (e) => e.status === 400 && /trusts other contracts/.test(e.message));
});

test("liquidity deposited into a position that isn't locked (minted earlier, kept) is refused", async () => {
  // The fork repro: lock 1%, deposit 85% into a position minted in an earlier transaction.
  const h = variant(WPL, "0x0bad", (ev) => {
    const pu = ev.find((e) => same(e.from_address, C.EKUBO.core) && BigInt(e.keys[0]) === sel("PositionUpdated"));
    const extra = structuredClone(pu);
    extra.data[6] = "0x22ed00"; // another position id
    ev.push(extra);
  });
  await assert.rejects(LS.registerLaunch(h), (e) => e.status === 400 && /not locked/.test(e.message));
});

test("a locked position outside the listed pool is refused", async () => {
  const h = variant(WPL, "0x0bae", (ev) => {
    const pu = ev.find((e) => same(e.from_address, C.EKUBO.core) && BigInt(e.keys[0]) === sel("PositionUpdated"));
    pu.data[4] = "0x1"; // another tick spacing: another pool
  });
  await assert.rejects(LS.registerLaunch(h), (e) => e.status === 400 && /(no liquidity in the launch pool|not locked)/.test(e.message));
});

test("a taxed pool without STARKPad's tax extension (JOB) is not listed under today's rules", async () => {
  await assert.rejects(LS.registerLaunch(JOB), (e) => e.status === 400 && /tax-pool extension/.test(e.message));
});

test("an unknown transaction is pending; a malformed hash is a 400", async () => {
  assert.deepEqual(await LS.registerLaunch("0x1234"), { pending: true });
  await assert.rejects(LS.registerLaunch("0xzz"), (e) => e.status === 400);
  await assert.rejects(LS.registerLaunch({ toString: () => "0x" + "1".repeat(70) }), (e) => e.status === 400);
});

// --- real launches -------------------------------------------------------------------------

test("real mainnet launches still list (v2 taxed STONKS, v1 WPL), idempotently", async () => {
  const a = await LS.registerLaunch(STONKS);
  assert.equal(a.launch.symbol, "STONKS");
  assert.equal(a.launch.version, 2);
  assert.equal(a.launch.taxBps, 200);
  assert.equal(a.launch.nftId, "2289208");
  const b = await LS.registerLaunch(WPL);
  assert.equal(b.launch.symbol, "WPL");
  assert.ok(b.launch.pooledPct > 99);
  const again = await LS.registerLaunch(WPL);
  assert.equal(again.launch.createdAt, b.launch.createdAt);
  assert.deepEqual(readJson(INDEX).map((e) => e.symbol).sort(), ["STONKS", "WPL"]);
});

test("a launch whose index entry was lost is re-indexed by registering it again", async () => {
  fs.writeFileSync(path.join(DATA, `${INDEX}.json`), JSON.stringify(readJson(INDEX).filter((e) => e.symbol !== "WPL")));
  const undo = later(10_000); // past the index memo and the store's read cache
  try {
    await LS.registerLaunch(WPL);
  } finally {
    undo();
  }
  assert.ok(readJson(INDEX).some((e) => e.symbol === "WPL"));
});

test("a failed index read is a 503 and never runs the legacy migration over current data", async () => {
  const legacy = { "0x01": { token: "0x01", symbol: "OLD", name: "Old", createdAt: 1 } };
  fs.writeFileSync(path.join(DATA, "starknet:launches:v1.json"), JSON.stringify(legacy));
  const good = fs.readFileSync(path.join(DATA, `${INDEX}.json`), "utf8");
  fs.writeFileSync(path.join(DATA, `${INDEX}.json`), "{corrupt"); // the store "didn't answer"
  const undo = later(20_000);
  try {
    await assert.rejects(LS.launchIndex(), (e) => e.status === 503);
    assert.equal(fs.readFileSync(path.join(DATA, `${INDEX}.json`), "utf8"), "{corrupt"); // untouched
    // Readers still get a record (null-safe), writes refuse with a 503.
    const w = await LS.getLaunch(tokenOf(WPL));
    assert.equal(w?.symbol, "WPL");
  } finally {
    undo();
    fs.writeFileSync(path.join(DATA, `${INDEX}.json`), good);
    fs.rmSync(path.join(DATA, "starknet:launches:v1.json"));
  }
});

test("a migration (index absent) never overwrites a record written since", async () => {
  const t = tokenOf(WPL);
  const good = fs.readFileSync(path.join(DATA, `${INDEX}.json`), "utf8");
  fs.writeFileSync(path.join(DATA, "starknet:launches:v1.json"), JSON.stringify({ [t]: { token: t, symbol: "OLD", name: "Old", createdAt: 1 } }));
  fs.rmSync(path.join(DATA, `${INDEX}.json`));
  const undo = later(40_000);
  try {
    const idx = await LS.launchIndex();
    assert.deepEqual(idx.map((e) => e.token), [t]);
    assert.equal(readJson(`starknet:launch:v2:${t}`).symbol, "WPL"); // not replaced by the old blob
  } finally {
    undo();
    fs.writeFileSync(path.join(DATA, `${INDEX}.json`), good);
    fs.rmSync(path.join(DATA, "starknet:launches:v1.json"));
  }
});

// --- logos ------------------------------------------------------------------------------------

test("logos: magic bytes must match the claimed type; mismatched stored bytes are never served", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.equal(LS.imageKind(png), "image/png");
  assert.equal(LS.imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(LS.imageKind(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1")), "image/webp");
  assert.equal(LS.imageKind(Buffer.from("<html><script>alert(1)</script>")), null);
  assert.equal(LS.imageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  const tok = addr("7");
  const rec = { token: tok, symbol: "IMG", name: "Img", profile: { image: "kv", updatedAt: 1 }, createdAt: 1 };
  fs.writeFileSync(path.join(DATA, `starknet:launch:v2:${tok}.json`), JSON.stringify(rec));
  fs.writeFileSync(path.join(DATA, `starknet:launch-img:v2:${tok}.json`), JSON.stringify(`data:image/png;base64,${Buffer.from("<html><script>alert(1)</script>").toString("base64")}`));
  assert.equal(await LS.launchImage(tok), null);
  const tok2 = addr("6");
  fs.writeFileSync(path.join(DATA, `starknet:launch:v2:${tok2}.json`), JSON.stringify({ ...rec, token: tok2 }));
  fs.writeFileSync(path.join(DATA, `starknet:launch-img:v2:${tok2}.json`), JSON.stringify(`data:image/png;base64,${png.toString("base64")}`));
  assert.equal((await LS.launchImage(tok2))?.type, "image/png");
  // A token with no stored logo (or no launch at all) never reads an image key.
  assert.equal(await LS.launchImage(addr("5")), null);
});

// --- the launch form's input -------------------------------------------------------------------

const form = { creator: "0x" + "1".repeat(63), name: "Test", symbol: "TST", supply: 1e9, poolPct: 90, quote: "STRK", startMcapUsd: 5000 };
test("launch input: inherited names are not protection presets; non-finite allocation shares are 400s", () => {
  for (const p of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.throws(() => L.parseLaunch({ ...form, protection: p }), (e) => e.status === 400, p);
  for (const pct of ["Infinity", Infinity, 1e300, -1, "NaN"]) assert.throws(() => L.parseLaunch({ ...form, allocations: [{ to: "0x123", pct }] }), (e) => e.status === 400, String(pct));
  assert.equal(L.parseLaunch({ ...form, protection: "strict" }).protection, "strict");
  assert.equal(L.parseLaunch({ ...form, allocations: [{ to: "0x123", pct: 2.5 }] }).allocations.length, 1);
});

test("lockedPositionId reads the locked NFT in both layouts and the lock address per version", () => {
  const ev = rpc.get(rcKey(WPL)).events.map((e) => ({ from: e.from_address, keys: e.keys, data: e.data }));
  assert.equal(L.lockedPositionId(ev, 1), 2289002n);
  assert.equal(L.lockedPositionId(ev, 2), -1n);
});

// --- fees ---------------------------------------------------------------------------------------

test("fee bps: only an explicit 0 switches the fee off; junk is the default, never 0 or a crash", () => {
  assert.equal(F.feeBps(undefined), 100);
  assert.equal(F.feeBps(""), 100);
  assert.equal(F.feeBps("1%"), 100); // was Number("1%") || 0 = OFF
  assert.equal(F.feeBps("0.5"), 100); // was 0.5 -> BigInt(0.5) threw on every launch
  assert.equal(F.feeBps("0"), 0);
  assert.equal(F.feeBps("50"), 50);
  assert.equal(F.feeBps("500"), 100);
  const save = { ...process.env };
  try {
    process.env.STARKPAD_FEE_RECIPIENT = "";
    assert.equal(F.feeConfig().bps, 0); // no recipient: off, never a placeholder
    process.env.STARKPAD_FEE_RECIPIENT = V2.platformRecipient;
    process.env.STARKPAD_FEE_RECIPIENT_EVM = "";
    process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = "0x" + "ab".repeat(20);
    const c = F.feeConfig();
    assert.equal(c.bps, 100);
    assert.equal(c.evm, "0x" + "ab".repeat(20)); // "" falls back
    assert.ok(F.isPlatformOwner(V2.platformRecipient) && !F.isPlatformOwner("0x" + "1".repeat(63)));
  } finally {
    for (const k of ["STARKPAD_FEE_RECIPIENT", "STARKPAD_FEE_RECIPIENT_EVM", "NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT"]) if (save[k] === undefined) delete process.env[k]; else process.env[k] = save[k];
  }
});

// --- callers ------------------------------------------------------------------------------------

test("caller buckets: IPv6 by /64 (one host can't mint 2^64 buckets), IPv4 as is", () => {
  const ip = (h) => A.callerIp(new Request("http://x/", { headers: h }));
  assert.equal(ip({ "x-real-ip": "203.0.113.7" }), "203.0.113.7");
  assert.equal(ip({ "x-real-ip": "2001:db8:1:2:aaaa:bbbb:cccc:dddd" }), ip({ "x-real-ip": "2001:db8:1:2::1" }));
  assert.notEqual(ip({ "x-real-ip": "2001:db8:1:2::1" }), ip({ "x-real-ip": "2001:db8:1:3::1" }));
  assert.equal(ip({ "x-real-ip": "::ffff:198.51.100.4" }), "198.51.100.4");
  assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 198.51.100.9" }), "198.51.100.9"); // never the caller-typed left entry
  assert.equal(ip({}), "local");
});

// --- signatures ---------------------------------------------------------------------------------

test("a Starknet signature check against busy nodes (HTTP 200 + -32005) is 'unreachable', not 'invalid'", async () => {
  rpcHook = (j) => (j.method === "starknet_call" ? json({ jsonrpc: "2.0", id: j.id, error: { code: -32005, message: "Limit exceeded" } }) : null);
  try {
    const typed = (await import("../lib/starknet/profile.ts")).profileTypedData("0x" + "2".repeat(63), {}, 1);
    assert.equal(await CV.verifyStarknetTyped("0x" + "3".repeat(63), typed, ["0x1", "0x2"]), "unreachable");
  } finally {
    rpcHook = null;
  }
});

// --- read costs ---------------------------------------------------------------------------------

test("balances: an extra that reverts the aggregate costs one lone read, not one per token", async () => {
  const BAD = addr("4");
  const owner = addr("9");
  const MULTI = "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225";
  rpcHook = (j) => {
    if (j.method !== "starknet_call") return null;
    const r = j.params.request;
    if (same(r.contract_address, MULTI)) {
      const cd = r.calldata;
      const n = Number(BigInt(cd[0]));
      const addrs = Array.from({ length: n }, (_, i) => cd[1 + i * 4]);
      if (addrs.some((a) => same(a, BAD))) return json({ jsonrpc: "2.0", id: j.id, error: { code: 40, message: "Contract error" } });
      return json({ jsonrpc: "2.0", id: j.id, result: ["0x10", "0x" + n.toString(16), ...addrs.flatMap(() => ["0x2", "0x0", "0x0"])] });
    }
    if (same(r.contract_address, BAD)) {
      const s = BigInt(r.entry_point_selector);
      if (s === sel("decimals")) return json({ jsonrpc: "2.0", id: j.id, result: ["0x12"] });
      if (s === sel("symbol") || s === sel("name")) return json({ jsonrpc: "2.0", id: j.id, result: ["0x424144"] });
    }
    return json({ jsonrpc: "2.0", id: j.id, error: { code: 40, message: "Contract error" } });
  };
  try {
    const before = calls.length;
    const r = await T.balancesOf(owner, [BAD]);
    const made = calls.slice(before).filter((c) => c.method === "starknet_call");
    const lone = made.filter((c) => BigInt(c.params.request.entry_point_selector) === sel("balance_of"));
    assert.equal(lone.length, 1, `lone balance reads: ${lone.length}`);
    assert.equal(made.filter((c) => same(c.params.request.contract_address, MULTI)).length, 2);
    assert.ok(r.holdings.length >= C.CORE_TOKENS.length);
    assert.ok(!r.holdings.some((h) => same(h.address, BAD))); // unread, not shown as 0
  } finally {
    rpcHook = null;
  }
});

test("token metadata: 'not a token' is remembered (no repeated chain reads)", async () => {
  const NOPE = addr("8");
  const before = calls.length;
  await assert.rejects(T.tokenMeta(NOPE), (e) => e.status === 400);
  const first = calls.length - before;
  await assert.rejects(T.tokenMeta(NOPE), (e) => e.status === 400);
  assert.ok(first > 0);
  assert.equal(calls.length - before, first);
});

test("rewards: concurrent asks for one token share one read; non-v2 tokens answer null", async () => {
  const tok = addr("a");
  let classReads = 0;
  rpcHook = (j) => {
    if (j.method !== "starknet_getClassHashAt") return null;
    classReads++;
    return json({ jsonrpc: "2.0", id: j.id, result: "0x123" });
  };
  try {
    const rs = await Promise.all([RW.rewardsInfo(tok), RW.rewardsInfo(tok, addr("b")), RW.rewardsInfo(tok)]);
    assert.deepEqual(rs, [null, null, null]);
    assert.equal(classReads, 1);
    assert.equal(await RW.rewardsInfo(tok), null);
    assert.equal(classReads, 1);
  } finally {
    rpcHook = null;
  }
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
