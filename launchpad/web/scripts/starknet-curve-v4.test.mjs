// Curve pad v4 (v3 + the premium-free list, premium window <= 300 s) wiring, offline, with a FAKE v4 entry
// (STARKPAD_CURVE_V4_TEST_JSON) on a mocked Starknet node:
// - gate off: no `v4` in curvePad.json = everything as today (child process "unconfigured"); v4 configured but not on
//   chain = the same (child process "undeployed");
// - create vs create_with_exempt calldata; the launch API body still fits its cap with 50 addresses;
// - the server refuses what the pad refuses (window 301, rate 3001, 51 addresses, zero, creator, duplicate, a list
//   without a premium, a list off v4);
// - premium quotes at the window's edges (0, 1, window-1, window, after), listed vs not, own tx vs paymaster;
//   planCurveTrade quotes a listed taker as 0x0 when the buy is not its own tx; bundles: the payer decides;
// - the index decodes PremiumExemptSet; the token page's list comes from it (or the pad's view).
// Nothing leaves this process, nothing is signed or sent.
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

const CASE = process.env.CURVE_V4_CASE ?? "";
const V4PAD = "0x054a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a";
const V4CLASS = "0x4c0ffee000000000000000000000000000000000000000000000000000000004";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-curve-v4-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: "0x0" + "5".repeat(63), STARKPAD_ROUTER: "" });
if (CASE === "unconfigured") delete process.env.STARKPAD_CURVE_V4_TEST_JSON;
else process.env.STARKPAD_CURVE_V4_TEST_JSON = JSON.stringify({ pad: V4PAD, padClass: V4CLASS, deployBlock: 17_000_000, protocolFeeBps: 100, protocolFeeMinBps: 100, protocolFeeMaxBps: 600, lpBaseFee: "3402823669209384634633746074317682114", tickSpacing: 19802, platformSupplyBps: 50, maxLaunchFeeBps: 3000, maxLaunchFeeWindow: 300, maxPremiumExempt: 50 });
delete process.env.STARKPAD_CURVE_V2_TEST_JSON;
delete process.env.STARKPAD_CURVE_V3_TEST_JSON;
delete process.env.VERCEL;
process.chdir(TMP);

const { hash } = await import("starknet");
const CP = await import("../lib/starknet/curvePad.ts");
const CQ = await import("../lib/starknet/curveQuote.ts");
const V4 = await import("../lib/starknet/curveV4.ts");
const CV = await import("../lib/server/starknet/curve.ts");
const PB = await import("../lib/server/starknet/planBatch.ts");
const E = await import("../lib/starknet/encode.ts");
const C = await import("../lib/starknet/constants.ts");

const STRK = C.STRK.address;
const V1PAD = CP.CURVE.pad;
const OWNER = CP.CURVE.owner;
const T1 = "0x00" + "11".repeat(31); // a v1 launch
const T4 = "0x00" + "44".repeat(31); // a v4 launch, premium 10% over 120 s, opened 1 s ago, list [X1, X2] (indexed)
const T4B = "0x00" + "4b".repeat(31); // a v4 launch, premium on, no event in the index (the pad's view answers: [X3])
const T4M = "0x00" + "4d".repeat(31); // a v4 launch with a max per wallet (MW below), no premium, opened an hour ago
const CREATOR = "0x00" + "c0".repeat(31);
const X1 = "0x00" + "a1".repeat(31), X2 = "0x00" + "a2".repeat(31), X3 = "0x00" + "a3".repeat(31);
const STRANGER = "0x00" + "5e".repeat(31);
const NOW = 1_900_000_000;
const u = (v) => [E.hexFelt(BigInt(v) & ((1n << 128n) - 1n)), E.hexFelt(BigInt(v) >> 128n)];
const same = (a, b) => BigInt(a) === BigInt(b);

// ── the mocked chain ─────────────────────────────────────────────────────────────────────────────
const chain = { v4Deployed: CASE !== "undeployed", curves: new Map() };
const s4 = CP.supplySplit(50);
chain.curves.set(BigInt(T1), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote)), realTokenReserves: CP.INITIAL_REAL_TOKEN_RESERVES / 2n });
chain.curves.set(BigInt(T4), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50) });
chain.curves.set(BigInt(T4B), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50) });
chain.curves.set(BigInt(T4M), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50) });
const onPad = { [BigInt(T1)]: V1PAD, [BigInt(T4)]: V4PAD, [BigInt(T4B)]: V4PAD, [BigInt(T4M)]: V4PAD };
const LAUNCH = { [BigInt(T1)]: { createdAt: NOW - 3600, fee: 0, win: 0 }, [BigInt(T4)]: { createdAt: NOW - 1, fee: 1000, win: 120 }, [BigInt(T4B)]: { createdAt: NOW - 10, fee: 2500, win: 300 }, [BigInt(T4M)]: { createdAt: NOW - 3600, fee: 0, win: 0 } };
const EXEMPT = { [BigInt(T4)]: [X1, X2], [BigInt(T4B)]: [X3] };
const NAMES = ["get_launch", "get_curve", "receivers", "get_config", "protocol_fee_range", "platform_supply_terms", "platform_supply", "owner", "fee_terms", "pool_key", "lp_position", "quote_buy_exact_in", "quote_sell", "epoch", "decimals", "symbol", "name", "balance_of", "is_allowlisted", "bought_in_window", "is_premium_exempt", "premium_exempt_list", "premium_exempt_count", "max_wallet_tiers", "max_wallet_status"];
const SEL = new Map(NAMES.map((n) => [BigInt(hash.getSelectorFromName(n)), n]));
const curveFelts = (c) => [...u(c.virtualTokenReserves), ...u(c.virtualQuoteReserves), ...u(c.realTokenReserves), ...u(c.realQuoteReserves), ...u(CP.TOTAL_SUPPLY), c.complete ? "0x1" : "0x0", c.migrated ? "0x1" : "0x0"];
const launchFelts = (tok, protocol) => { const l = LAUNCH[tok]; return ["0x1", CREATOR, STRK, E.hexFelt(l.createdAt), E.hexFelt(protocol), "0x1e", "0x2710", ...u(CP.CURVE.defaultVirtualQuote), E.hexFelt(l.fee), E.hexFelt(l.win), ...u(0), "0x0", "0x0", "0x0", "0x1", CREATOR]; };
const listed = (tok, who) => (EXEMPT[tok] ?? []).some((a) => same(a, who));
const quoteLog = []; // the buyer each quote_buy_exact_in was asked for
// v4 max per wallet (docs/STARKPAD_TIERED_MAX_WALLET.md): per token { rows: [[fromMcap, bps]], status: felts | "fail" }; none = no rule
const MW = new Map();
const HELD = new Map(); // `${token}:${owner}` -> raw balance (the tokens' balance_of)
function call(addr, name, cd) {
  const a = BigInt(addr);
  const isV4 = a === BigInt(V4PAD), isV1 = a === BigInt(V1PAD);
  if (!isV4 && !isV1) return name === "decimals" ? ["0x6"] : name === "balance_of" ? u(HELD.get(`${a}:${BigInt(cd[0])}`) ?? 0n) : null;
  if (name === "owner") return [OWNER];
  if (name === "get_config") {
    const sp = CP.supplySplit(isV4 ? 50 : 0);
    return [C.EKUBO.core, C.EKUBO.positions, "0x1234", isV4 ? "0x28f5c28f5c28f5c28f5c28f5c28f5c2" : "0x0", "0x4d5a", OWNER, "0x64", "0x1e", isV4 ? "0x2710" : "0x1f40", "0x0", ...u(CP.TOTAL_SUPPLY), ...u(sp.virtualToken), ...u(sp.curve), ...u(sp.pool), "0x6"];
  }
  if (name === "protocol_fee_range" && isV4) return ["0x64", "0x258"];
  if (name === "platform_supply_terms" && isV4) return ["0x32", ...u(s4.cut)];
  const tok = BigInt(cd[0] ?? 0);
  const mine = onPad[tok] !== undefined && BigInt(onPad[tok]) === a;
  if (name === "get_launch") return mine ? launchFelts(tok, isV4 ? 250 : 100) : ["0x0", ...Array(17).fill("0x0")];
  if (!mine) return null; // UNKNOWN_TOKEN
  if (name === "get_curve") return curveFelts(chain.curves.get(tok));
  if (name === "receivers") return [CREATOR, "0x0", CREATOR, "0x0", "0x0", "0x0"];
  if (name === "platform_supply" && isV4) return [OWNER, ...u(s4.cut)];
  if (name === "fee_terms" && isV4) return ["0x51eb851eb851eb851eb851eb851eb85", "0xfa", "0xfa"];
  if (name === "is_premium_exempt" && isV4) return [listed(tok, cd[1]) ? "0x1" : "0x0"];
  if (name === "max_wallet_tiers" && isV4) { const m = MW.get(tok); return m ? [E.hexFelt(m.rows.length), ...m.rows.flatMap(([f, b, tx = 0]) => [...u(f), E.hexFelt(b), E.hexFelt(tx)])] : ["0x0"]; }
  if (name === "max_wallet_status" && isV4) { const m = MW.get(tok); return !m ? Array(17).fill("0x0") : m.status === "fail" ? null : m.status; }
  if (name === "premium_exempt_list" && isV4) return [E.hexFelt((EXEMPT[tok] ?? []).length), ...(EXEMPT[tok] ?? [])];
  if (name === "quote_buy_exact_in") {
    // the pad's _premium_bps with direct = true (the quote views): opening -> 0, listed -> 0, else the decaying rate
    const amt = BigInt(cd[1]), buyer = cd[3], l = LAUNCH[tok];
    quoteLog.push(BigInt(buyer));
    const prem = isV4 && listed(tok, buyer) ? 0 : CP.premiumBps(l.fee, l.win, l.createdAt, NOW);
    const premFee = (amt * BigInt(prem)) / 10_000n;
    return [...u((amt - premFee) / 10n ** 12n), ...u(amt - premFee), ...u(0), ...u(0), ...u(premFee), ...u(amt)];
  }
  if (name === "quote_sell") { const amt = BigInt(cd[1]); return [...u(amt), ...u(amt * 1000n), ...u(1), ...u(1), ...u(amt * 1000n - 2n)]; }
  return null;
}
const createdEvent = (token, pad, block) => {
  const data = [STRK, ...E.byteArray("Name"), ...E.byteArray("SYM"), ...E.byteArray("uri"), ...u(CP.CURVE.defaultVirtualQuote), ...u(0), ...u(0), ...u(0), "0x64", "0x1e", "0x2710", "0x3e8", "0x78", ...u(0), "0x0", "0x0", "0x0", E.hexFelt(NOW - 1)];
  return { from_address: pad, keys: [hash.getSelectorFromName("Created"), token, CREATOR], data, block_number: block, transaction_hash: "0x" + block.toString(16) };
};
const exemptEvent = (token, accounts, block) => ({ from_address: V4PAD, keys: [hash.getSelectorFromName("PremiumExemptSet"), token], data: [E.hexFelt(accounts.length), E.hexFelt(accounts.length), ...accounts], block_number: block, transaction_hash: "0x" + block.toString(16) });
// T4's PremiumExemptSet rides in its launch tx (same hash as its Created); T4B's list is NOT in the index
const EVENTS = { [BigInt(V1PAD)]: [createdEvent(T1, V1PAD, 17_000_100)], [BigInt(V4PAD)]: [createdEvent(T4, V4PAD, 17_000_200), exemptEvent(T4, [X1, X2], 17_000_200), createdEvent(T4B, V4PAD, 17_000_150)] };
const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
const rpcLog = [];
globalThis.fetch = async (_url, init) => {
  const body = init?.body && /^\s*\{/.test(String(init.body)) ? JSON.parse(init.body) : null;
  if (!body?.jsonrpc) return new Response("{}", { status: 404 });
  const ok = (result) => json({ jsonrpc: "2.0", id: body.id, result });
  const err = (code, message) => json({ jsonrpc: "2.0", id: body.id, error: { code, message } });
  rpcLog.push(body);
  if (body.method === "starknet_getClassHashAt") {
    const a = BigInt(body.params.contract_address);
    if (a === BigInt(V1PAD)) return ok(CP.CURVE.padClass);
    if (a === BigInt(V4PAD) && chain.v4Deployed) return ok(V4CLASS);
    return err(20, "Contract not found");
  }
  if (body.method === "starknet_getNonce") return err(20, "Contract not found"); // no dry runs here
  if (body.method === "starknet_getBlockWithTxHashes") return ok({ timestamp: NOW });
  if (body.method === "starknet_blockNumber") return ok(17_000_300);
  if (body.method === "starknet_getEvents") {
    // keys: [[selA, selB]] = key[0] is selA OR selB (the node's filter)
    const f = body.params.filter;
    const sels = f.keys[0].map(BigInt);
    const evs = (EVENTS[BigInt(f.address)] ?? []).filter((e) => sels.includes(BigInt(e.keys[0])) && e.block_number >= f.from_block.block_number);
    return ok({ events: evs });
  }
  if (body.method === "starknet_call") {
    const r = body.params.request;
    const res = call(r.contract_address, SEL.get(BigInt(r.entry_point_selector)), r.calldata);
    return res ? ok(res) : err(40, "Contract error: UNKNOWN_TOKEN");
  }
  return err(40, "unsupported");
};
const calledOn = (pad, name) => rpcLog.some((b) => b.method === "starknet_call" && same(b.params.request.contract_address, pad) && same(b.params.request.entry_point_selector, hash.getSelectorFromName(name)));
const launch = (extra = {}) => CV.planCurveLaunch({ creator: CREATOR, name: "Vee Four", symbol: "VFOUR", devBuy: "10", antiSnipeBps: 1000, antiSnipeSecs: 120, ...extra });
const rejects400 = (p, re) => assert.rejects(p, (e) => e.status === 400 && (!re || re.test(e.message)));

// the child-process cases (bottom of the file) skip the tests below
const T = CASE ? () => {} : test;

// ── gate ──────────────────────────────────────────────────────────────────────────────────────────
T("gate: curvePad.json has no v4 entry today; the fake one is read only through the non-production override", () => {
  const J = JSON.parse(fs.readFileSync(new URL("../lib/starknet/curvePad.json", import.meta.url), "utf8"));
  assert.ok(!J.v4?.pad, "curvePad.json must not carry a v4 pad until the owner deploys it");
  const src = fs.readFileSync(new URL("../lib/starknet/curvePad.ts", import.meta.url), "utf8");
  assert.match(src, /process\.env\.NODE_ENV === "production" \|\| !process\.env\.STARKPAD_CURVE_V4_TEST_JSON/);
  assert.ok(CP.CURVE_V4 && same(CP.CURVE_V4.pad, V4PAD));
  assert.equal(CP.CURVE_V4.maxLaunchFeeWindow, 300);
  assert.equal(CP.CURVE_V4.maxLaunchFeeBps, 3000);
  assert.equal(CP.CURVE_V4.maxPremiumExempt, 50);
  assert.equal(CP.MAX_WINDOW_SECS, 3600, "v1-v3 keep their hour");
  assert.equal(CP.MAX_WINDOW_SECS_V4, 300);
  // the launch form shows the box only for a v4 config with the premium on
  const form = fs.readFileSync(new URL("../components/starknet/curve/CurveLaunch.tsx", import.meta.url), "utf8");
  assert.match(form, /\{cfg\?\.v4 && premium\.bps > 0 && <PremiumFreeBox /);
  assert.match(form, /\.\.\.\(cfg\?\.v4 && pf\.list\.length \? \{ premiumFree: pf\.list \} : \{\}\)/);
  assert.deepEqual(V4.premiumFreeFormOut("0x123", CREATOR, false), { list: [], parsed: null, problem: null, error: "" });
});

T("gate off, unconfigured (child process): v1 exactly as today", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", new URL(import.meta.url).pathname], { env: { ...process.env, CURVE_V4_CASE: "unconfigured" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /UNCONFIGURED OK/);
});

T("gate off, configured but not on chain (child process): nothing routes to v4, its pad isn't read", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", new URL(import.meta.url).pathname], { env: { ...process.env, CURVE_V4_CASE: "undeployed" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /UNDEPLOYED OK/);
});

// ── calldata ──────────────────────────────────────────────────────────────────────────────────────
T("calldata: no list = `create` exactly as before; a list = `create_with_exempt` (the same calldata + len + addresses)", () => {
  const input = { name: "A", symbol: "A", metadataUri: "u", quote: STRK, salt: "0x5", virtualQuote: BigInt(CP.CURVE.defaultVirtualQuote), launchFeeBps: 1000, launchFeeWindow: 120, maxBuyBps: 0, maxBuyWindow: 0, allowlistWindow: 0, terms: { protocolFeeBps: 100, creatorFeeBps: 30, lpCreatorShareBps: 10_000 }, allowlist: [] };
  const plain = CP.createCall(V4PAD, input);
  assert.equal(plain.entry_point, "create");
  assert.deepEqual(plain.calldata, CP.createCalldata(input));
  assert.deepEqual(CP.createCall(V4PAD, input, []), plain);
  const ex = CP.createCall(V4PAD, input, [X1, X2]);
  assert.equal(ex.entry_point, "create_with_exempt");
  assert.ok(same(ex.contract_address, V4PAD));
  assert.deepEqual(ex.calldata, [...CP.createCalldata(input), "0x2", E.hexFelt(BigInt(X1)), E.hexFelt(BigInt(X2))]);
  assert.deepEqual(CP.createWithExemptCalldata(input, [X1]).slice(-2), ["0x1", E.hexFelt(BigInt(X1))]);
});

T("the launch API body with 200 bundle wallets, 200 allowlisted and 50 premium-free fits the route's cap unchanged", () => {
  const addr = (i) => "0x" + (BigInt(i) + 0x1000n).toString(16).padStart(64, "0");
  const body = { action: "launch", creator: CREATOR, name: "x".repeat(32), symbol: "X".repeat(11), virtualQuote: CP.CURVE.defaultVirtualQuote, devBuy: "1000000.123456789012345678",
    bundle: Array.from({ length: CP.MAX_BUNDLE_WALLETS }, (_, i) => ({ to: addr(i), strk: "123456.123456789012345678" })), antiSnipeBps: 3000, antiSnipeSecs: 300, maxBuyBps: 100, maxBuySecs: 3600,
    allowlist: Array.from({ length: CP.MAX_ALLOWLIST }, (_, i) => addr(1000 + i)), allowlistSecs: 3600, platformFeePct: 6, premiumFree: Array.from({ length: 50 }, (_, i) => addr(5000 + i)) };
  const size = Buffer.byteLength(JSON.stringify(body));
  const route = fs.readFileSync(new URL("../app/api/starknet/curve/route.ts", import.meta.url), "utf8");
  const cap = Number(/readJsonCapped\(req, ([\d_]+)\)/.exec(route)[1].replace(/_/g, ""));
  assert.ok(size < cap / 2, `${size} bytes vs the ${cap} cap`);
});

// ── validation ────────────────────────────────────────────────────────────────────────────────────
T("a new launch goes to v4: create on the v4 pad; v4's caps: premium window <= 300 s, rate <= 30%", async () => {
  const p = await launch();
  assert.ok(same(p.pad, V4PAD));
  assert.equal(p.calls[0].entry_point, "create");
  assert.ok(same(p.calls[0].contract_address, V4PAD));
  assert.deepEqual(p.platformSupply, { bps: 50, tokens: String(s4.cut) });
  assert.deepEqual(p.premiumFree, []);
  await rejects400(launch({ antiSnipeSecs: 301 }), /anti-snipe window \(s\): 0-300/);
  await rejects400(launch({ antiSnipeSecs: 3600 }), /0-300/);
  await rejects400(launch({ antiSnipeBps: 3001 }), /anti-snipe fee \(bps\): 0-3000/);
  assert.ok(await launch({ antiSnipeBps: 3000, antiSnipeSecs: 300 }));
  // the presets the form offers all fit (soft 1000/120, hard 2500/300); max buy / allowlist windows keep their hour
  assert.ok(await launch({ antiSnipeBps: 2500, antiSnipeSecs: 300, maxBuyBps: 50, maxBuySecs: 900, allowlist: [X3], allowlistSecs: 3600 }));
});

T("the premium-free list: create_with_exempt with the list; refused exactly as the pad refuses it", async () => {
  const p = await launch({ premiumFree: [X1, X2] });
  assert.equal(p.calls[0].entry_point, "create_with_exempt");
  assert.deepEqual(p.calls[0].calldata.slice(-3), ["0x2", E.hexFelt(BigInt(X1)), E.hexFelt(BigInt(X2))]);
  assert.deepEqual(p.premiumFree, [X1, X2].map(E.snAddress));
  assert.equal((await launch({ premiumFree: [] })).calls[0].entry_point, "create");
  const many = (n) => Array.from({ length: n }, (_, i) => "0x" + (BigInt(i) + 0x9000n).toString(16));
  assert.equal((await launch({ premiumFree: many(50) })).calls[0].calldata.slice(-51)[0], "0x32");
  await rejects400(launch({ premiumFree: many(51) }), /up to 50/);
  await rejects400(launch({ premiumFree: ["0x0"] }), /zero address/);
  await rejects400(launch({ premiumFree: [CREATOR] }), /your own wallet/);
  await rejects400(launch({ premiumFree: [X1, "0x" + BigInt(X1).toString(16)] }), /twice/);
  await rejects400(launch({ premiumFree: ["nope"] }), /not a Starknet address/);
  await rejects400(launch({ premiumFree: "0x1" }), /a list/);
  await rejects400(launch({ antiSnipeBps: 0, antiSnipeSecs: 0, premiumFree: [X1] }), /only with the anti-snipe premium on/);
});

T("the form's box refuses the same things, says how many, and keeps duplicates visible (not dropped)", () => {
  const p = V4.parsePremiumFree(`${X1}\n${X2}, ${X1}; 0x0 nope ${CREATOR}`, CREATOR);
  assert.deepEqual(p.list, [X1, X2].map(E.snAddress));
  assert.deepEqual(p.dupes, [E.snAddress(X1)]);
  assert.ok(p.zero && p.creator);
  assert.deepEqual(p.invalid, ["nope"]);
  assert.equal(V4.premiumFreeProblem(p).key, "Not Starknet addresses: {list}");
  assert.equal(V4.premiumFreeProblem(V4.parsePremiumFree("0x0")).key, "The zero address can't be on the list");
  assert.equal(V4.premiumFreeProblem(V4.parsePremiumFree(CREATOR, CREATOR)).key, "Your own wallet can't be on the list (your opening buys pay no premium)");
  assert.deepEqual(V4.premiumFreeProblem(V4.parsePremiumFree(`${X1} ${X1}`)), { key: "Listed more than once: {list}", vars: { list: `${E.snAddress(X1).slice(0, 8)}…${E.snAddress(X1).slice(-4)}` } });
  const over = V4.parsePremiumFree(Array.from({ length: 52 }, (_, i) => "0x" + (i + 1).toString(16)).join(" "));
  assert.deepEqual(V4.premiumFreeProblem(over), { key: "Up to 50 addresses: remove {n}", vars: { n: 2 } });
  const out = V4.premiumFreeFormOut(`${X1} ${X1}`, CREATOR, true);
  assert.deepEqual(out.list, []);
  assert.match(out.error, /^Listed more than once: 0x00a1a1…a1a1$/);
  assert.deepEqual(V4.premiumFreeFormOut(`${X1}\n${X2}`, CREATOR, true).list, [X1, X2].map(E.snAddress));
  assert.deepEqual(V4.checkPremiumFree(undefined, CREATOR, 0), { value: [] });
  assert.deepEqual(V4.checkPremiumFree([], CREATOR, 0), { value: [] });
});

// ── premium quotes ────────────────────────────────────────────────────────────────────────────────
T("premium quote math at the window's edges: listed + own tx = 0; listed via paymaster = the stranger's rate", () => {
  const C0 = 1_000_000, L = CREATOR;
  const s = { ...CQ.stateFromWire({ virtualQuoteReserves: CP.CURVE.defaultVirtualQuote, virtualTokenReserves: String(CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote)).virtualTokenReserves), realQuoteReserves: "0", realTokenReserves: String(CP.INITIAL_REAL_TOKEN_RESERVES), complete: false, migrated: false, protocolFeeBps: 100, creatorFeeBps: 30, launchFeeBps: 1000, launchFeeWindow: 120, createdAt: C0, launcher: L, chainNow: C0, readAt: 0, premiumExempt: [X1] }) };
  assert.deepEqual(s.premiumExempt, [X1]);
  const rows = [
    // [t, launcher, listed own tx, listed paymaster, stranger]
    [0, 0, 0, 1000, 1000],
    [1, 991, 0, 991, 991],
    [119, 8, 0, 8, 8],
    [120, 0, 0, 0, 0],
    [500, 0, 0, 0, 0],
  ];
  for (const [dt, launcher, own, pm, stranger] of rows) {
    const t = C0 + dt;
    assert.equal(CQ.premiumFor(s, t, L), launcher, `launcher +${dt}`);
    assert.equal(CQ.premiumFor(s, t, X1), own, `listed own +${dt}`);
    assert.equal(CQ.premiumFor(s, t, X1, true), own);
    assert.equal(CQ.premiumFor(s, t, X1, false), pm, `listed paymaster +${dt}`);
    assert.equal(CQ.premiumFor(s, t, STRANGER), stranger, `stranger +${dt}`);
    assert.equal(CQ.premiumFor(s, t, STRANGER, false), stranger);
    assert.equal(CQ.premiumFor(s, t, undefined), stranger, "no wallet: the stranger's rate");
    assert.equal(CQ.premiumFor(s, t, STRANGER), CP.premiumBps(1000, 120, C0, t));
  }
  // the buy quote follows: own tx gets more tokens than the same buy through a paymaster, until the window ends
  const raw = 100n * 10n ** 18n;
  assert.ok(CQ.quoteBuyExactIn(s, raw, C0 + 1, X1).tokens > CQ.quoteBuyExactIn(s, raw, C0 + 1, X1, false).tokens);
  assert.equal(CQ.quoteBuyExactIn(s, raw, C0 + 1, X1, false).tokens, CQ.quoteBuyExactIn(s, raw, C0 + 1, STRANGER).tokens);
  assert.equal(CQ.quoteBuyExactIn(s, raw, C0 + 120, X1).tokens, CQ.quoteBuyExactIn(s, raw, C0 + 120, X1, false).tokens);
  // off v4 (no list in the state) nothing changes: the case-insensitive match never fires
  const v1 = { ...s, premiumExempt: undefined };
  assert.equal(CQ.premiumFor(v1, C0 + 1, X1), 991);
  assert.equal(CQ.onPremiumFreeList(v1, X1), false);
  assert.equal(CQ.onPremiumFreeList({ premiumExempt: null }, X1), false, "unread list: quoted with the premium");
  assert.equal(CQ.onPremiumFreeList(s, "0x" + BigInt(X1).toString(16).toUpperCase().replace("0X", "")), true);
});

T("server quote: a listed taker in its own tx is quoted 0; through a paymaster (ownTx false) it is quoted as 0x0", async () => {
  const t0 = quoteLog.length;
  const own = await CV.planCurveTrade({ taker: X1, token: T4, side: "buy", amount: "100" });
  assert.equal(quoteLog[t0], BigInt(X1));
  assert.deepEqual(own.premium, { bps: 0, startBps: 1000, endsAt: NOW - 1 + 120, now: NOW, listed: true, ownTx: true });
  assert.equal(own.fees.premium, "0");
  const pm = await CV.planCurveTrade({ taker: X1, token: T4, side: "buy", amount: "100", ownTx: false });
  assert.equal(quoteLog[t0 + 1], 0n, "quoted as the zero address (never listed, never the launcher)");
  assert.deepEqual(pm.premium, { bps: CP.premiumBps(1000, 120, NOW - 1, NOW), startBps: 1000, endsAt: NOW + 119, now: NOW, listed: true, ownTx: false });
  assert.equal(pm.premium.bps, 991);
  assert.ok(BigInt(pm.out) < BigInt(own.out));
  assert.ok(BigInt(pm.minOut) < BigInt(own.minOut), "the floor holds what the chain charges through a paymaster");
  // the buy itself is still the taker's (recipient = taker), only the quote differs
  assert.ok(same(pm.calls[1].calldata.at(-1), X1));
  const stranger = await CV.planCurveTrade({ taker: STRANGER, token: T4, side: "buy", amount: "100" });
  assert.equal(stranger.premium.listed, false);
  assert.equal(stranger.premium.bps, 991);
  assert.equal(stranger.out, pm.out);
  // sells and v1 launches carry no premium info
  assert.equal((await CV.planCurveTrade({ taker: X1, token: T4, side: "sell", amount: "1000" })).premium, undefined);
  assert.equal((await CV.planCurveTrade({ taker: X1, token: T1, side: "buy", amount: "10" })).premium, undefined);
  assert.ok(!calledOn(V1PAD, "is_premium_exempt"));
});

T("bundles: the payer decides (listed payer in its own tx = 0 for every recipient; via paymaster = the premium)", async () => {
  const r = await CV.readCurve(T4);
  const entries = [{ to: STRANGER, strk: 10n ** 19n }, { to: X2, strk: 10n ** 19n }];
  const own = await CV._test.planCurveBundle(X1, T4, r, entries, 0, 300, false, true);
  assert.equal(own.premiumBps, 0);
  assert.equal(own.premiumExempt, true);
  const pm = await CV._test.planCurveBundle(X1, T4, r, entries, 0, 300, false, false);
  assert.equal(pm.premiumBps, CP.premiumBps(1000, 120, NOW - 1, NOW + 1));
  assert.equal(pm.premiumExempt, false);
  assert.ok(BigInt(pm.rows[0].minOut) < BigInt(own.rows[0].minOut));
  // a payer not on the list pays it even when a recipient is listed
  const other = await CV._test.planCurveBundle(STRANGER, T4, r, [{ to: X1, strk: 10n ** 19n }], 0, 300, false, true);
  assert.ok(other.premiumBps > 0);
  assert.equal(other.premiumExempt, false);
  // v1: no premiumExempt key at all
  const v1 = await CV._test.planCurveBundle(X1, T1, await CV.readCurve(T1), entries, 0, 300, false, true);
  assert.equal("premiumExempt" in v1, false);
});

T("batch legs: ownTx false passes through to the curve planner; absent = own tx", () => {
  const legs = PB.readPlanBatch({ legs: [{ kind: "curve", taker: X1, token: T4, side: "buy", amount: "1", ownTx: false }, { kind: "curve", taker: X1, token: T4, side: "buy", amount: "1" }, { kind: "curve", taker: X1, token: T4, side: "buy", amount: "1", ownTx: true }] });
  assert.equal(legs[0].ownTx, false);
  assert.equal("ownTx" in legs[1], false);
  assert.equal("ownTx" in legs[2], false);
  const route = fs.readFileSync(new URL("../app/api/starknet/swap/batch/route.ts", import.meta.url), "utf8");
  assert.match(route, /leg\.ownTx === false \? \{ ownTx: false \} : \{\}/);
  const bulk = fs.readFileSync(new URL("../components/starknet/curve/BulkBuy.tsx", import.meta.url), "utf8");
  assert.match(bulk, /kind: "curve", taker: w\.addr, token, side: importSide, amount: sizes\[i\], slippageBps: leg, ownTx: false \}/);
});

T("own tx in the browser: wallet apps always; a STARKPad account only with STRK left for gas (else the paymaster)", () => {
  const R = 15n * 10n ** 17n, S = 10n ** 19n;
  assert.equal(V4.buyIsOwnTx({ virtual: false, strkBalance: 0n, spend: S, reserve: R }), true);
  assert.equal(V4.buyIsOwnTx({ virtual: false, strkBalance: null, spend: S, reserve: R }), true);
  assert.equal(V4.buyIsOwnTx({ virtual: true, strkBalance: S + R, spend: S, reserve: R }), true);
  assert.equal(V4.buyIsOwnTx({ virtual: true, strkBalance: S + R - 1n, spend: S, reserve: R }), false);
  assert.equal(V4.buyIsOwnTx({ virtual: true, strkBalance: null, spend: S, reserve: R }), false, "unread balance: quoted with the premium");
});

// ── index and token page ──────────────────────────────────────────────────────────────────────────
T("PremiumExemptSet decode: keys [selector, token], data [count, len, ...accounts]; anything else is not half-read", () => {
  const sel = hash.getSelectorFromName("PremiumExemptSet");
  assert.deepEqual(V4.decodePremiumExemptSet([sel, T4], ["0x2", "0x2", X1, X2]), { token: E.snAddress(T4), count: 2, accounts: [X1, X2].map(E.snAddress) });
  assert.deepEqual(V4.decodePremiumExemptSet([sel, T4], ["0x0", "0x0"]), { token: E.snAddress(T4), count: 0, accounts: [] });
  assert.equal(V4.decodePremiumExemptSet([sel, T4], ["0x2", "0x1", X1]), null, "count != len");
  assert.equal(V4.decodePremiumExemptSet([sel, T4], ["0x2", "0x2", X1]), null, "short");
  assert.equal(V4.decodePremiumExemptSet([sel, T4], ["0x1", "0x1", X1, X2]), null, "long");
  assert.equal(V4.decodePremiumExemptSet([sel], ["0x0", "0x0"]), null, "no token key");
  assert.equal(V4.decodePremiumExemptSet([sel, T4], ["0x33", "0x33", ...Array(51).fill(X1)]), null, "over 50");
  assert.equal(V4.decodePremiumExemptSet([sel, T4], ["zz", "0x0"]), null);
});

T("the index scans v4's Created + PremiumExemptSet in one OR filter, lists launches only, counts each list", async () => {
  const idx = await CV.curveIndex();
  assert.deepEqual(idx.map((e) => e.token), [T4, T4B, T1].map(E.snAddress)); // the exempt event is not a launch
  const by = Object.fromEntries(idx.map((e) => [e.token, e]));
  assert.equal(by[E.snAddress(T4)].premiumExempt, 2);
  assert.equal(by[E.snAddress(T4B)].premiumExempt, 0, "no event indexed");
  assert.equal("premiumExempt" in by[E.snAddress(T1)], false);
  const scan = rpcLog.find((b) => b.method === "starknet_getEvents" && same(b.params.filter.address, V4PAD));
  assert.deepEqual(scan.params.filter.keys[0].map(BigInt), [BigInt(hash.getSelectorFromName("Created")), BigInt(hash.getSelectorFromName("PremiumExemptSet"))]);
  const v1scan = rpcLog.find((b) => b.method === "starknet_getEvents" && same(b.params.filter.address, V1PAD));
  assert.equal(v1scan.params.filter.keys[0].length, 1, "v1's scan is unchanged");
});

T("token page: the list from the index, else the pad's view; v1 pages carry none", async () => {
  assert.deepEqual(await CV.premiumFreeList(T4), [X1, X2].map(E.snAddress));
  assert.ok(!rpcLog.some((b) => b.method === "starknet_call" && same(b.params.request.entry_point_selector, hash.getSelectorFromName("premium_exempt_list")) && same(b.params.request.calldata[0], T4)), "T4 came from the index");
  assert.deepEqual(await CV.premiumFreeList(T4B), [E.snAddress(X3)]);
  assert.deepEqual(await CV.premiumFreeList(T1), []);
  const p = await CV.curvePage(T4, []);
  assert.deepEqual(p.premiumFree, { list: [X1, X2].map(E.snAddress) });
  assert.deepEqual(p.platformSupply, { bps: 50, to: E.snAddress(OWNER), amount: String(s4.cut), pct: 0.5 });
  assert.equal((await CV.curvePage(T1, [])).premiumFree, null);
  // the page component renders it only for v4 launches with a premium, "-" while unread
  const page = fs.readFileSync(new URL("../app/(site)/starknet/curve/[token]/page.tsx", import.meta.url), "utf8");
  assert.match(page, /\{d\.premiumFree && l\.launchFeeBps > 0 && <PremiumFreeList /);
  const comp = fs.readFileSync(new URL("../components/starknet/curve/PremiumFree.tsx", import.meta.url), "utf8");
  assert.match(comp, /t\("Premium-free list \(\{n\}\)", \{ n: list \? list\.length : "-" \}\)/);
});

T("board and config: v4 is the fee + supply pad new launches use; the owner's supply setter targets it", async () => {
  const b = await CV.curveBoard();
  assert.equal(b.live, true);
  assert.ok(b.config.v4 && same(b.config.v4.pad, V4PAD));
  assert.deepEqual({ ...b.config.v4, pad: undefined }, { pad: undefined, maxLaunchFeeBps: 3000, maxLaunchFeeWindow: 300, maxPremiumExempt: 50 });
  assert.ok(same(b.config.v3.pad, V4PAD));
  assert.ok(same(b.config.v2.pad, V4PAD));
  assert.equal(b.config.platformSupplyBps, 50);
  assert.ok(same(await CV.padFor(T4), V4PAD) && same(await CV.padFor(T1), V1PAD));
  assert.ok(CV.isCurveV4Pad(V4PAD) && CV.isFeePad(V4PAD) && CV.isSupplyPad(V4PAD) && !CV.isSupplyPad(V1PAD));
  assert.deepEqual(CV.curvePads().map(BigInt), [BigInt(V1PAD), BigInt(V4PAD)]);
  const a = await CV.planAdmin({ op: "supply", sender: OWNER, bps: 30 });
  assert.ok(same(a.calls[0].contract_address, V4PAD));
  assert.equal(CV.publicConfig(0.1).v4, null, "not live: no v4 in the config");
});

// ── max per wallet (v4) ───────────────────────────────────────────────────────────────────────────
const MWL = await import("../lib/starknet/maxWallet.ts");
const ROWS = [{ fromMcap: "0", maxBps: 200, maxTxBps: 0 }, { fromMcap: String(120_000n * 10n ** 18n), maxBps: 150, maxTxBps: 0 }, { fromMcap: String(600_000n * 10n ** 18n), maxBps: 10_000, maxTxBps: 0 }];
// status felts: tiers, tier, max_bps, max_tokens(u256), mcap(u256), pending_tier, pending_at, pending_max_tokens(u256), removed,
// max_tx_bps, max_tx_tokens(u256), pending_max_tx_tokens(u256)
const st = ({ tier = 0, bps = 200, max = MWL.capOfBps(200), pTier = 0, pAt = 0, pMax = 0n, removed = 0, txBps = bps, txMax = max, pTxMax = pMax } = {}) =>
  ["0x3", E.hexFelt(tier), E.hexFelt(bps), ...u(max), ...u(46_000n * 10n ** 18n), E.hexFelt(pTier), E.hexFelt(pAt), ...u(pMax), E.hexFelt(removed), E.hexFelt(txBps), ...u(txMax), ...u(pTxMax)];

T("max per wallet: launch rows go out as create_with_limits (the exempt calldata + rows); none = create as before", async () => {
  const p = await launch({ maxWallet: ROWS });
  assert.equal(p.calls[0].entry_point, "create_with_limits");
  const rows = MWL.checkMaxWalletBody(ROWS).value;
  assert.deepEqual(p.calls[0].calldata.slice(-13), MWL.tiersCalldata(rows));
  assert.deepEqual(MWL.tiersCalldata(rows).slice(0, 5), ["0x3", "0x0", "0x0", "0xc8", "0x0"]);
  assert.deepEqual(p.calls[0].calldata.slice(-14, -13), ["0x0"], "an empty premium-free list before the rows");
  assert.deepEqual(p.maxWallet, ROWS);
  const plain = await launch();
  assert.equal(plain.calls[0].entry_point, "create");
  assert.deepEqual(plain.maxWallet, []);
  // with a premium-free list too: one call carrying both
  const both = await launch({ maxWallet: ROWS, premiumFree: [X1] });
  assert.equal(both.calls[0].entry_point, "create_with_limits");
  assert.deepEqual(both.calls[0].calldata.slice(-15, -13), ["0x1", E.hexFelt(BigInt(X1))]);
  // max per buy rides in the same rows
  const tx = await launch({ maxWallet: [{ fromMcap: "0", maxBps: 200, maxTxBps: 50 }] });
  assert.deepEqual(tx.calls[0].calldata.slice(-5), ["0x1", "0x0", "0x0", "0xc8", "0x32"]);
});

T("max per wallet: the server refuses what the pad refuses (bounds, 4 rows, first row 0, rising thresholds)", async () => {
  await rejects400(launch({ maxWallet: [{ fromMcap: "0", maxBps: 49 }] }), /0\.5% to 100%/);
  await rejects400(launch({ maxWallet: [{ fromMcap: "0", maxBps: 10_001 }] }), /0\.5% to 100%/);
  await rejects400(launch({ maxWallet: [{ fromMcap: "5", maxBps: 200 }] }), /first row starts at 0/);
  await rejects400(launch({ maxWallet: [{ fromMcap: "0", maxBps: 200 }, { fromMcap: "0", maxBps: 150 }] }), /higher than the row above/);
  await rejects400(launch({ maxWallet: Array.from({ length: 5 }, (_, i) => ({ fromMcap: String(i * 1000), maxBps: 200 })) }), /4/);
  await rejects400(launch({ maxWallet: "2%" }), /a list/);
  assert.ok(await launch({ maxWallet: [{ fromMcap: "0", maxBps: 50 }] }), "0.5% is the floor");
  assert.ok(await launch({ maxWallet: [{ fromMcap: "0", maxBps: 10_000 }] }), "100% is allowed");
  await rejects400(launch({ maxWallet: [{ fromMcap: "0", maxBps: 200, maxTxBps: 201 }] }), /max per buy/);
  await rejects400(launch({ maxWallet: [{ fromMcap: "0", maxBps: 200, maxTxBps: 49 }] }), /max per buy/);
});

T("max per wallet: an opening buy over the first row's cap is refused before signing (the creator is not exempt)", async () => {
  // a row without its own max per buy caps each buy at its max per wallet (maxTxBps 0 = maxBps, as the pad stores it), so
  // ONE opening buy over the cap is refused as a buy; the per-wallet sum shows when several buys that each fit add up
  await rejects400(launch({ devBuy: "2000", maxWallet: [{ fromMcap: "0", maxBps: 50 }] }), /max per buy at launch/);
  assert.ok(await launch({ devBuy: "100", maxWallet: [{ fromMcap: "0", maxBps: 50 }] }));
  await rejects400(launch({ devBuy: "0", bundle: [{ to: X1, strk: "200" }, { to: X1, strk: "200" }], maxWallet: [{ fromMcap: "0", maxBps: 50 }] }), /max per wallet at launch/);
  // max per buy at launch: each opening buy on its own (400 STRK ~ 0.87% is over 0.5% per buy; 100 STRK ~ 0.22% fits)
  await rejects400(launch({ devBuy: "400", maxWallet: [{ fromMcap: "0", maxBps: 200, maxTxBps: 50 }] }), /max per buy at launch/);
  assert.ok(await launch({ devBuy: "100", maxWallet: [{ fromMcap: "0", maxBps: 200, maxTxBps: 50 }] }));
});

T("max per wallet: buy plans read the cap and the balance on chain; over = not signable; unread = 503; no rule = as before", async () => {
  assert.equal((await CV.planCurveTrade({ taker: STRANGER, token: T4, side: "buy", amount: "100" })).maxWallet, undefined, "a v4 launch made without rows");
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st() });
  const cap = MWL.capOfBps(200);
  HELD.set(`${BigInt(T4M)}:${BigInt(STRANGER)}`, cap - 500n * 10n ** 6n);
  const small = await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "1" });
  assert.equal(small.maxWallet.over, false);
  assert.equal(small.maxWallet.cap, String(cap));
  assert.equal(small.maxWallet.room, String(500n * 10n ** 6n));
  assert.equal(small.maxWallet.pct, "2%");
  const big = await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "1000" });
  assert.equal(big.maxWallet.over, true);
  assert.equal(big.sim.ok, false);
  assert.match(big.sim.revertReason, /Max per wallet 2%: this wallet can buy up to 500 more tokens/);
  assert.ok(BigInt(big.maxWallet.roomStrk) > 0n && BigInt(big.maxWallet.roomStrk) < 1000n * 10n ** 18n);
  assert.equal(big.maxWallet.perBuy, false);
  // "Buy the maximum": the STRK it offers lands under the cap
  const q = BigInt(big.maxWallet.roomStrk);
  const max = await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: `${q / 10n ** 18n}.${(q % 10n ** 18n).toString().padStart(18, "0").slice(0, 6)}` });
  assert.equal(max.maxWallet.over, false);
  // sells are never checked
  assert.equal((await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "sell", amount: "1000" })).maxWallet, undefined);
  // a stricter tier landing within the horizon: the plan uses it and says so
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st({ pTier: 1, pAt: NOW + 30, pMax: MWL.capOfBps(150) }) });
  const tight = await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "1" });
  assert.equal(tight.maxWallet.tightening, true);
  assert.equal(tight.maxWallet.cap, String(MWL.capOfBps(150)));
  assert.equal(tight.maxWallet.pct, "1.5%");
  assert.equal(tight.maxWallet.over, true, "the wallet already holds more than 1.5%");
  // a per-buy cap tighter than the wallet room: the plan says per buy
  HELD.clear();
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st({ txBps: 50, txMax: 300n * 10n ** 6n }) });
  const pb = await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "1000" });
  assert.equal(pb.maxWallet.perBuy, true);
  assert.equal(pb.maxWallet.over, true);
  assert.equal(pb.maxWallet.room, String(300n * 10n ** 6n));
  assert.match(pb.sim.revertReason, /Max per buy 0\.5%: one buy can get up to 300 tokens/);
  assert.equal((await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "100" })).maxWallet.over, false);
  // the creator removed it: no cap
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st({ removed: 1, max: 0n }) });
  assert.equal((await CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "1000" })).maxWallet, undefined);
  // unread status: no plan at all
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: "fail" });
  await assert.rejects(CV.planCurveTrade({ taker: STRANGER, token: T4M, side: "buy", amount: "1" }), (e) => e.status === 503);
  // v1 launches never read it
  assert.equal((await CV.planCurveTrade({ taker: X1, token: T1, side: "buy", amount: "10" })).maxWallet, undefined);
  MW.delete(BigInt(T4M));
  HELD.clear();
});

T("max per wallet: bundles check every recipient's balance after its buys", async () => {
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st() });
  const r = await CV.readCurve(T4M);
  assert.ok(await CV._test.planCurveBundle(X1, T4M, r, [{ to: X1, strk: 10n ** 19n }, { to: X2, strk: 10n ** 19n }], 0, 300, false, true));
  HELD.set(`${BigInt(T4M)}:${BigInt(X2)}`, MWL.capOfBps(200));
  await rejects400(CV._test.planCurveBundle(X1, T4M, r, [{ to: X1, strk: 10n ** 19n }, { to: X2, strk: 10n ** 19n }], 0, 300, false, true), /max per wallet 2%/);
  // max per buy: each entry on its own (10 STRK ~ 216k tokens > a 100k per-buy cap)
  HELD.clear();
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st({ txBps: 50, txMax: 100_000n * 10n ** 6n }) });
  await rejects400(CV._test.planCurveBundle(X1, T4M, r, [{ to: X1, strk: 10n ** 19n }], 0, 300, false, true), /max per buy/);
  assert.ok(await CV._test.planCurveBundle(X1, T4M, r, [{ to: X1, strk: 10n ** 18n }, { to: X1, strk: 10n ** 18n }], 0, 300, false, true));
  MW.delete(BigInt(T4M));
  HELD.clear();
});

T("max per wallet: the state endpoint and the token page carry it only for a v4 launch with a rule", async () => {
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: st() });
  const w = await CV.readMaxWallet(T4M);
  assert.deepEqual(w.rows, ROWS);
  assert.equal(w.status.maxBps, 200);
  assert.equal(await CV.readMaxWallet(T1), undefined);
  MW.set(BigInt(T4M), { rows: ROWS.map((r) => [BigInt(r.fromMcap), r.maxBps]), status: "fail" });
  assert.equal(await CV.readMaxWallet(T4M), null);
  MW.delete(BigInt(T4M));
  const route = fs.readFileSync(new URL("../app/api/starknet/curve/route.ts", import.meta.url), "utf8");
  assert.match(route, /readMaxWallet/);
});

// ── child-process cases ───────────────────────────────────────────────────────────────────────────
if (CASE === "unconfigured") {
  assert.equal(CP.CURVE_V4, null);
  const p = await launch();
  assert.ok(same(p.pad, V1PAD));
  assert.equal(p.calls[0].entry_point, "create");
  assert.ok(same(p.calls[0].contract_address, V1PAD));
  assert.equal("premiumFree" in p, false);
  assert.ok(await launch({ antiSnipeSecs: 3600 }), "v1 keeps its hour");
  await assert.rejects(launch({ premiumFree: [X1] }), (e) => e.status === 409);
  const b = await CV.curveBoard();
  assert.equal(b.config.v4, null);
  assert.equal(b.config.v3, null);
  assert.deepEqual(CV.curvePads().map(BigInt), [BigInt(V1PAD)]);
  assert.ok(!rpcLog.some((x) => x.method === "starknet_getClassHashAt" && same(x.params.contract_address, V4PAD)), "no read of a pad that isn't configured");
  console.log("UNCONFIGURED OK");
}
if (CASE === "undeployed") {
  const p = await launch();
  assert.ok(same(p.pad, V1PAD));
  assert.equal(p.calls[0].entry_point, "create");
  assert.ok(await launch({ antiSnipeSecs: 3600 }));
  await assert.rejects(launch({ premiumFree: [X1] }), (e) => e.status === 409);
  assert.ok(same(await CV.padFor(T4), V1PAD));
  const b = await CV.curveBoard();
  assert.equal(b.config.v4, null);
  assert.deepEqual(b.launches.map((l) => l.token), [E.snAddress(T1)]);
  assert.ok(!calledOn(V4PAD, "get_config") && !calledOn(V4PAD, "get_launch") && !calledOn(V4PAD, "is_premium_exempt"));
  console.log("UNDEPLOYED OK");
}
