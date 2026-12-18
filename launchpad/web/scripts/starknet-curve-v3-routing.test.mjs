// Curve pad v3 wiring, offline, with a FAKE v3 entry (STARKPAD_CURVE_V3_TEST_JSON) on a mocked Starknet
// node: new launches go to v3 (ahead of v1) and project on the launch's 0.5% curve; v1 and v3 launches
// both show on the board with their own progress; padFor / token pages / trades / fees read each pad;
// the owner's supply-rate setter; v3 configured but not on chain = everything stays on v1. Nothing
// leaves this process, nothing is signed or sent.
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

const V3PAD = "0x07d91f4a506931a448f168d9921babcba61be783d328c202672ff1c564514f1a";
const V3CLASS = "0x2fd3a45f00000000000000000000000000000000000000000000000000877c08d";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-curve-v3-"));
Object.assign(process.env, {
  KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: "0x0" + "5".repeat(63), STARKPAD_ROUTER: "",
  STARKPAD_CURVE_V3_TEST_JSON: JSON.stringify({ pad: V3PAD, padClass: V3CLASS, deployBlock: 17_000_000, protocolFeeBps: 100, protocolFeeMinBps: 100, protocolFeeMaxBps: 600, lpBaseFee: "3402823669209384634633746074317682114", tickSpacing: 19802, platformSupplyBps: 50 }),
});
delete process.env.STARKPAD_CURVE_V2_TEST_JSON;
delete process.env.VERCEL;
process.chdir(TMP);

const { hash } = await import("starknet");
const CP = await import("../lib/starknet/curvePad.ts");
const CV = await import("../lib/server/starknet/curve.ts");
const E = await import("../lib/starknet/encode.ts");
const C = await import("../lib/starknet/constants.ts");
const FH = await import("../lib/feeHistory.ts");

const STRK = C.STRK.address;
const V1PAD = CP.CURVE.pad;
const OWNER = CP.CURVE.owner;
const T1 = "0x00" + "11".repeat(31); // a v1 launch
const T3 = "0x00" + "33".repeat(31); // a v3 launch (0.5%)
const T3G = "0x00" + "3a".repeat(31); // a graduated v3 launch
const CREATOR = "0x00" + "c0".repeat(31);
const NOW = 1_900_000_000;
const u = (v) => [E.hexFelt(BigInt(v) & ((1n << 128n) - 1n)), E.hexFelt(BigInt(v) >> 128n)];
const same = (a, b) => BigInt(a) === BigInt(b);

// ── the mocked chain ─────────────────────────────────────────────────────────────────────────────
const chain = {
  v3Deployed: true,
  supplyBps: 50, // the v3 pad's rate now (platform_supply_terms)
  cfgBps: 50, // the rate get_config's initial reserves are computed at (they agree unless mid-change)
  curves: new Map(), // token -> curve state
};
const s3 = CP.supplySplit(50);
chain.curves.set(BigInt(T1), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote)), realTokenReserves: CP.INITIAL_REAL_TOKEN_RESERVES / 2n });
chain.curves.set(BigInt(T3), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50), realTokenReserves: s3.curve / 4n });
chain.curves.set(BigInt(T3G), { ...CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50), realTokenReserves: 0n, complete: true, migrated: true });
const onPad = { [BigInt(T1)]: V1PAD, [BigInt(T3)]: V3PAD, [BigInt(T3G)]: V3PAD };
const NAMES = ["get_launch", "get_curve", "receivers", "get_config", "protocol_fee_range", "platform_supply_terms", "platform_supply", "owner", "fee_terms", "pool_key", "lp_position", "quote_buy_exact_in", "quote_sell", "epoch", "decimals", "symbol", "name", "balance_of", "is_allowlisted", "bought_in_window"];
const SEL = new Map(NAMES.map((n) => [BigInt(hash.getSelectorFromName(n)), n]));
const curveFelts = (c) => [...u(c.virtualTokenReserves), ...u(c.virtualQuoteReserves), ...u(c.realTokenReserves), ...u(c.realQuoteReserves), ...u(CP.TOTAL_SUPPLY), c.complete ? "0x1" : "0x0", c.migrated ? "0x1" : "0x0"];
const launchFelts = (protocol) => ["0x1", CREATOR, STRK, E.hexFelt(NOW - 3600), E.hexFelt(protocol), "0x1e", "0x2710", ...u(CP.CURVE.defaultVirtualQuote), "0x0", "0x0", ...u(0), "0x0", "0x0", "0x0", "0x1", CREATOR];
function call(addr, name, cd) {
  const a = BigInt(addr);
  const isV3 = a === BigInt(V3PAD), isV1 = a === BigInt(V1PAD);
  if (!isV3 && !isV1) return name === "decimals" ? ["0x6"] : null;
  if (name === "owner") return [OWNER];
  if (name === "get_config") {
    const sp = CP.supplySplit(isV3 ? chain.cfgBps : 0);
    return [C.EKUBO.core, C.EKUBO.positions, "0x1234", isV3 ? "0x28f5c28f5c28f5c28f5c28f5c28f5c2" : "0x0", "0x4d5a", OWNER, "0x64", "0x1e", isV3 ? "0x2710" : "0x1f40", "0x0", ...u(CP.TOTAL_SUPPLY), ...u(sp.virtualToken), ...u(sp.curve), ...u(sp.pool), "0x6"];
  }
  if (name === "protocol_fee_range" && isV3) return ["0x64", "0x258"];
  if (name === "platform_supply_terms" && isV3) return [E.hexFelt(chain.supplyBps), ...u(CP.supplySplit(chain.supplyBps).cut)];
  const tok = BigInt(cd[0] ?? 0);
  const mine = onPad[tok] !== undefined && BigInt(onPad[tok]) === a;
  if (name === "get_launch") return mine ? launchFelts(isV3 ? 250 : 100) : ["0x0", ...Array(17).fill("0x0")];
  if (!mine) return null; // UNKNOWN_TOKEN
  if (name === "get_curve") return curveFelts(chain.curves.get(tok));
  if (name === "receivers") return [CREATOR, "0x0", CREATOR, "0x0", "0x0", "0x0"];
  if (name === "platform_supply" && isV3) return [OWNER, ...u(s3.cut)];
  if (name === "fee_terms" && isV3) return ["0x51eb851eb851eb851eb851eb851eb85", "0xfa", "0xfa"]; // pool fee 3.5%, 2.5% platform
  if (name === "pool_key") return [BigInt(STRK) < tok ? STRK : E.hexFelt(tok), BigInt(STRK) < tok ? E.hexFelt(tok) : STRK, "0x8f5c28f5c28f5c28f5c28f5c28f5c28", "0x4d5a", E.hexFelt(a)];
  if (name === "lp_position" && isV3) return ["0x3e8", E.hexFelt(7n * 10n ** 18n), E.hexFelt(9n * 10n ** 12n)];
  if (name === "quote_buy_exact_in") { const amt = BigInt(cd[1]); return [...u(amt / 10n ** 12n), ...u(amt), ...u(0), ...u(0), ...u(0), ...u(amt)]; }
  if (name === "quote_sell") { const amt = BigInt(cd[1]); return [...u(amt), ...u(amt * 1000n), ...u(1), ...u(1), ...u(amt * 1000n - 2n)]; }
  return null;
}
const createdEvent = (token, pad, block) => {
  const data = [STRK, ...E.byteArray("Name"), ...E.byteArray("SYM"), ...E.byteArray("uri"), ...u(CP.CURVE.defaultVirtualQuote), ...u(0), ...u(0), ...u(0), "0x64", "0x1e", "0x2710", "0x0", "0x0", ...u(0), "0x0", "0x0", "0x0", E.hexFelt(NOW - block)];
  return { from_address: pad, keys: [hash.getSelectorFromName("Created"), token, CREATOR], data, block_number: block, transaction_hash: "0x" + block.toString(16) };
};
const EVENTS = { [BigInt(V1PAD)]: [createdEvent(T1, V1PAD, 17_000_100)], [BigInt(V3PAD)]: [createdEvent(T3, V3PAD, 17_000_200), createdEvent(T3G, V3PAD, 17_000_150)] };
// dry runs: off (undeployed accounts) unless a test registers the account and a trace builder
const sim = { accounts: new Set(), hook: null };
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
    if (a === BigInt(V3PAD) && chain.v3Deployed) return ok(V3CLASS);
    return err(20, "Contract not found");
  }
  if (body.method === "starknet_getNonce") return sim.accounts.has(BigInt(body.params.contract_address)) ? ok("0x1") : err(20, "Contract not found");
  if (body.method === "starknet_simulateTransactions" && sim.hook) return ok(sim.hook(body.params.transactions[0]));
  if (body.method === "starknet_getBlockWithTxHashes") return ok({ timestamp: NOW });
  if (body.method === "starknet_blockNumber") return ok(Math.max(0, ...Object.values(EVENTS).flat().map((e) => e.block_number ?? 0)) + 10);
  if (body.method === "starknet_getEvents") {
    const f = body.params.filter;
    const sel = BigInt(f.keys[0][0]);
    const evs = (EVENTS[BigInt(f.address)] ?? []).filter((e) => BigInt(e.keys[0]) === sel && e.block_number >= f.from_block.block_number);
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

// the "v3 configured, not deployed" case re-runs this file in a child process with CURVE_V3_CASE set:
// there the tests below are skipped and only that case runs (bottom of the file)
const T = process.env.CURVE_V3_CASE ? () => {} : test;

// ── tests ─────────────────────────────────────────────────────────────────────────────────────────
T("the fake v3 entry is read (test override, never in production)", () => {
  assert.ok(CP.CURVE_V3);
  assert.ok(same(CP.CURVE_V3.pad, V3PAD));
  assert.equal(CP.CURVE_V3.platformSupplyBps, 50);
  assert.ok(same(CP.CURVE_V3.tokenClass, CP.CURVE.tokenClass)); // v3 keeps v1's token class
  const src = fs.readFileSync(new URL("../lib/starknet/curvePad.ts", import.meta.url), "utf8");
  assert.match(src, /process\.env\.NODE_ENV === "production" \|\| !process\.env\.STARKPAD_CURVE_V3_TEST_JSON/);
});

T("a new launch goes to v3: create on the v3 pad, token deployed by it, buys projected on the 0.5% curve", async () => {
  chain.supplyBps = chain.cfgBps = 50;
  const p = await CV.planCurveLaunch({ creator: CREATOR, name: "Vee Three", symbol: "VTHREE", devBuy: "1000", bundle: [{ to: "0x00" + "b1".repeat(31), strk: "250.5" }] });
  assert.ok(same(p.pad, V3PAD));
  assert.equal(p.calls[0].entry_point, "create");
  assert.ok(same(p.calls[0].contract_address, V3PAD));
  assert.ok(p.calls.slice(1).every((c) => !same(c.contract_address, V1PAD)));
  assert.deepEqual(p.platformSupply, { bps: 50, tokens: String(s3.cut) });
  // the creator chose 1% by default inside v3's fee range; projection = the contract's math on its own curve
  const fees = { protocolBps: p.terms.protocolFeeBps, creatorBps: p.terms.creatorFeeBps, premiumBps: 0 };
  let st = CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50);
  const b1 = CP.buyExactInBreakdown(st, 1000n * 10n ** 18n, fees); st = CP.afterBuy(st, b1);
  const b2 = CP.buyExactInBreakdown(st, 2505n * 10n ** 17n, fees);
  assert.deepEqual(p.buys.map((b) => b.tokens), [String(b1.tokens), String(b2.tokens)]);
  // v1's curve would have given more tokens: the projection is NOT v1's
  assert.ok(CP.buyExactInBreakdown(CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote)), 1000n * 10n ** 18n, fees).tokens > b1.tokens);
  // the token address is the one the v3 pad deploys
  const ctor = CP.tokenCtorCalldata("Vee Three", "VTHREE", "https://starkpad.fun", V3PAD, CREATOR);
  const want = E.snAddress(hash.calculateContractAddressFromHash(hash.computePoseidonHashOnElements([CREATOR, p.salt]), CP.CURVE.tokenClass, ctor, V3PAD));
  assert.equal(p.token, want);
  assert.ok(Math.abs(p.caps.raiseStrk - CP.capsFor(BigInt(CP.CURVE.defaultVirtualQuote), 50).raiseQuote) < 1e-9);
});

T("the owner's rate is read live (1%), and a rate changing under the plan is refused, not mis-projected", async () => {
  chain.supplyBps = chain.cfgBps = 100;
  const p = await CV.planCurveLaunch({ creator: CREATOR, name: "One", symbol: "ONE", devBuy: "500" });
  assert.deepEqual(p.platformSupply, { bps: 100, tokens: String(CP.supplySplit(100).cut) });
  const fees = { protocolBps: p.terms.protocolFeeBps, creatorBps: p.terms.creatorFeeBps, premiumBps: 0 };
  assert.equal(p.buys[0].tokens, String(CP.buyExactInBreakdown(CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 100), 500n * 10n ** 18n, fees).tokens));
  chain.cfgBps = 50;
  await assert.rejects(CV.planCurveLaunch({ creator: CREATOR, name: "Two", symbol: "TWO", devBuy: "1" }), (e) => e.status === 409);
  chain.supplyBps = chain.cfgBps = 50;
});

T("review regression: the platform owner (= v3's fee recipient) launching with a dev buy passes the dry run (the cut is expected)", async () => {
  // a v3-faithful trace: create pays the cut to the fee recipient (get_config), each buy delivers its min out
  const TRANSFER = hash.getSelectorFromName("Transfer"), BUY = BigInt(hash.getSelectorFromName("buy_exact_in"));
  sim.accounts.add(BigInt(OWNER)).add(BigInt(CREATOR));
  sim.hook = (tx) => {
    const cd = tx.calldata.map(BigInt); let i = 1; const evs = []; let token = 0n;
    for (let k = 0; k < Number(cd[0]); k++) {
      const sel = cd[i + 1], len = Number(cd[i + 2]), args = cd.slice(i + 3, i + 3 + len); i += 3 + len;
      if (sel === BUY) { token = args[0]; evs.push({ to: args[5], amt: args[3] + (args[4] << 128n) }); }
    }
    evs.unshift({ to: BigInt(OWNER), amt: CP.supplySplit(chain.supplyBps).cut });
    return [{ transaction_trace: { execute_invocation: { contract_address: tx.sender_address, events: [], calls: evs.map((e) => ({ contract_address: E.hexFelt(token), events: [{ keys: [TRANSFER, E.hexFelt(BigInt(V3PAD)), E.hexFelt(e.to)], data: [E.hexFelt(e.amt), "0x0"] }] })) } }, fee_estimation: { overall_fee: "0x1" } }];
  };
  try {
    const own = await CV.planCurveLaunch({ creator: OWNER, name: "Owner Coin", symbol: "OWN", devBuy: "1000" });
    assert.equal(own.sim.simulated, true);
    assert.equal(own.sim.ok, true, own.sim.revertReason);
    // anyone else: the cut is not theirs, their dev buy alone must arrive
    const other = await CV.planCurveLaunch({ creator: CREATOR, name: "Other", symbol: "OTH", devBuy: "1000" });
    assert.equal(other.sim.ok, true, other.sim.revertReason);
  } finally { sim.accounts.clear(); sim.hook = null; }
});

T("padFor: v3 tokens on v3, v1 tokens on v1; v3 tokens' on-chain fee comes from the v3 pad", async () => {
  assert.ok(same(await CV.padFor(T3), V3PAD));
  assert.ok(same(await CV.padFor(T1), V1PAD));
  assert.ok(CV.isCurveV3Pad(V3PAD) && CV.isFeePad(V3PAD) && !CV.isFeePad(V1PAD));
  assert.equal(await CV.curveV2FeeBps(T3), 250);
  assert.equal(await CV.curveV2FeeBps(T1), null);
  assert.deepEqual(CV.curvePads().map(BigInt), [BigInt(V1PAD), BigInt(V3PAD)]);
});

T("the board lists both pads' launches, each with progress against its own curve allocation", async () => {
  const b = await CV.curveBoard();
  assert.equal(b.live, true);
  assert.deepEqual(b.launches.map((l) => l.token), [T3, T3G, T1].map(E.snAddress)); // newest first
  const by = Object.fromEntries(b.launches.map((l) => [l.token, l]));
  assert.equal(by[E.snAddress(T1)].supplyBps, 0);
  assert.equal(by[E.snAddress(T1)].progress, 0.5);
  assert.equal(by[E.snAddress(T3)].supplyBps, 50);
  assert.equal(by[E.snAddress(T3)].progress, 0.75); // 1 - (curve/4)/curve, the 0.5% curve's allocation
  assert.ok(same(by[E.snAddress(T3)].pad, V3PAD));
  // the launch form: v3's fee range and its current supply share
  assert.ok(b.config.v3 && same(b.config.v3.pad, V3PAD));
  assert.equal(b.config.platformSupplyBps, 50);
  assert.ok(same(b.config.v2.pad, V3PAD));
  assert.equal(b.config.v2.minPlatformBps, 100);
});

T("token page: a v3 launch discloses the supply paid to the platform, caps on its own curve", async () => {
  const p = await CV.curvePage(T3, []);
  assert.ok(same(p.pad, V3PAD));
  assert.deepEqual(p.platformSupply, { bps: 50, to: E.snAddress(OWNER), amount: String(s3.cut), pct: 0.5 });
  assert.equal(p.progress, 0.75);
  assert.equal(p.onchainFee.platformBps, 250);
  const vq = BigInt(CP.CURVE.defaultVirtualQuote);
  assert.ok(Math.abs(p.raiseStrk - CP.capsFor(vq, 50).raiseQuote) < 1e-9);
  const v1 = await CV.curvePage(T1, []);
  assert.equal(v1.platformSupply, null);
  assert.equal(v1.onchainFee, null);
});

T("trades and claims on a v3 token call the v3 pad", async () => {
  const t = await CV.planCurveTrade({ taker: CREATOR, token: T3, side: "buy", amount: "10" });
  assert.ok(t.calls.every((c) => same(c.contract_address, STRK) || same(c.contract_address, V3PAD)));
  assert.ok(same(t.calls[1].contract_address, V3PAD));
  assert.ok(same(t.calls[0].calldata[0], V3PAD)); // the approval is to the v3 pad
  const s = await CV.planCurveTrade({ taker: CREATOR, token: T3, side: "sell", amount: "1000" });
  assert.ok(same(s.calls[1].contract_address, V3PAD));
  const info = await CV.communityInfo(T3);
  assert.ok(same(info.pad, V3PAD));
});

T("owner panel: set_platform_supply_bps on the v3 pad, owner only, 0..1%", async () => {
  const a = await CV.planAdmin({ op: "supply", sender: OWNER, bps: 30 });
  assert.equal(a.calls.length, 1);
  assert.ok(same(a.calls[0].contract_address, V3PAD));
  assert.equal(a.calls[0].entry_point, "set_platform_supply_bps");
  assert.deepEqual(a.calls[0].calldata, ["0x1e"]);
  assert.equal(a.current, 50);
  await assert.rejects(CV.planAdmin({ op: "supply", sender: CREATOR, bps: 30 }), (e) => e.status === 403);
  await assert.rejects(CV.planAdmin({ op: "supply", sender: OWNER, bps: 101 }), (e) => e.status === 400);
  await assert.rejects(CV.planAdmin({ op: "supply", sender: OWNER, bps: 0.5 }), (e) => e.status === 400);
  // per-token owner tools on a v3 token still go to the v3 pad
  const c = await CV.planAdmin({ op: "collect", sender: OWNER, token: T3G });
  assert.ok(same(c.calls[0].contract_address, V3PAD));
  assert.equal(c.calls[0].entry_point, "collect_lp_fees");
});

T("fees: a graduated v3 launch's LP fees split like _settle_lp; the keeper collects it; history decodes v2/v3 events", async () => {
  // _settle_lp: platform = fees * floor(bps * 2^128 / 10000) / pool_fee
  const pool = 0x51eb851eb851eb851eb851eb851eb85n;
  const q = (250n << 128n) / 10_000n;
  const sp = CV.feePadLpSplit(7n * 10n ** 18n, 250, pool);
  assert.equal(sp.platform, (7n * 10n ** 18n * q) / pool);
  assert.equal(sp.platform + sp.creator, 7n * 10n ** 18n);
  const f = await CV.feePadLpFees(T3G, V3PAD, 250);
  assert.ok(f && f.tokenFees + f.quoteFees === 7n * 10n ** 18n + 9n * 10n ** 12n);
  assert.equal(await CV.feePadLpFees(T1, V1PAD, 100), null); // v1 keeps its Positions-NFT reader
  const w = await CV.curveFeesWaiting();
  assert.deepEqual(w.map((x) => x.token), [E.snAddress(T3G)]);
  assert.equal(w[0].collect[0].entry_point, "collect_lp_fees");
  assert.ok(same(w[0].collect[0].contract_address, V3PAD));
  // LpFeesCollected: v1 9 felts (unchanged), v2/v3 14 felts (platform parts + rate + creator wallet)
  const d = [...u(100), ...u(1000), ...u(60), ...u(600), ...u(40), ...u(400), "0xfa", CREATOR];
  assert.deepEqual(FH.snCurveLp(["0x1", T3G], d), { token: T3G, creatorQuote: 600n, creatorToken: 60n, platformQuote: 400n, platformToken: 40n });
  assert.deepEqual(FH.snCurveLp(["0x1", T3G], [...d.slice(0, 13), "0x0"]), { token: T3G, creatorQuote: 0n, creatorToken: 0n, platformQuote: 400n, platformToken: 40n });
  const v1 = [...u(100), ...u(1000), ...u(60), ...u(600), CREATOR];
  assert.deepEqual(FH.snCurveLp(["0x1", T1], v1), { token: T1, creatorQuote: 600n, creatorToken: 60n, platformQuote: 400n, platformToken: 40n });
});

T("v3 configured but not on chain yet: nothing routes to it (launches stay on v1, its pad isn't read)", async () => {
  // fresh memo: a separate module instance would be cleaner; the live memo's 30 s negative TTL is
  // exercised by flipping the chain and asking a function that re-checks (curveV3Live is memoised,
  // so this case runs in its own process below)
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", new URL("./starknet-curve-v3-routing.test.mjs", import.meta.url).pathname], { env: { ...process.env, CURVE_V3_CASE: "undeployed" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /UNDEPLOYED OK/);
});

if (process.env.CURVE_V3_CASE === "undeployed") {
  chain.v3Deployed = false;
  const p = await CV.planCurveLaunch({ creator: CREATOR, name: "Old", symbol: "OLD", devBuy: "10" });
  assert.ok(same(p.pad, V1PAD));
  assert.equal(p.platformSupply, null);
  assert.ok(same(p.calls[0].contract_address, V1PAD));
  const fees = { protocolBps: p.terms.protocolFeeBps, creatorBps: p.terms.creatorFeeBps, premiumBps: 0 };
  assert.equal(p.buys[0].tokens, String(CP.buyExactInBreakdown(CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote)), 10n * 10n ** 18n, fees).tokens));
  assert.ok(same(await CV.padFor(T3), V1PAD));
  const b = await CV.curveBoard();
  assert.deepEqual(b.launches.map((l) => l.token), [E.snAddress(T1)]);
  assert.equal(b.config.v3, null);
  assert.equal(b.config.platformSupplyBps, 0);
  assert.ok(!calledOn(V3PAD, "get_config") && !calledOn(V3PAD, "get_launch"));
  console.log("UNDEPLOYED OK");
}
