// Worker for scripts/starknet-fees-v2.test.mjs (not a test itself): prints, as JSON, every STARKPad fee number and
// the calldata of representative swaps, a direct launch, bridge fee quotes and bundle plans, computed by the REAL
// modules against a mocked chain (nothing leaves this process, nothing is signed or sent). The test runs it once
// with NEXT_PUBLIC_STARKPAD_FEES_V2 unset (must equal scripts/fixtures/starknet-fees-v1.snapshot.json, recorded from
// the code BEFORE the switch existed: byte-for-byte the same behaviour) and once with it on (the new schedule).
//   node --experimental-strip-types scripts/starknet-fees-v2-snap.mjs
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

const FEE = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5"; // public: v2.json platformRecipient
const EVM_FEE = "0x" + "4".repeat(40);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-feesv2-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: FEE, STARKPAD_FEE_RECIPIENT_EVM: EVM_FEE, STARKPAD_ROUTER: "" });
for (const k of ["STARKPAD_FEE_BPS", "STARKPAD_SWAP_FEE_BPS", "STARKPAD_SUPPLY_BPS", "VERCEL", "STARKPAD_V6_TEST_JSON"]) delete process.env[k];
process.chdir(TMP);

// the launch's salt is random: fixed here so the predicted token (and every call that names it) is reproducible
const nodeCrypto = (await import("node:module")).createRequire(import.meta.url)("node:crypto");
nodeCrypto.randomBytes = (n) => Buffer.alloc(n, 0x5a);
const { hash } = await import("starknet");
const C = await import("../lib/starknet/constants.ts");
const E = await import("../lib/starknet/encode.ts");
const AF = await import("../lib/appFee.ts");
const F = await import("../lib/server/starknet/fees.ts");
const BF = await import("../lib/starknet/bridgeFee.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const { V2, V6 } = await import("../lib/starknet/v2.ts");
const SW = await import("../lib/server/starknet/swap.ts");
const CV = await import("../lib/server/starknet/curve.ts");
const L = await import("../lib/server/starknet/launch.ts");
const WP = await import("../lib/whitepaper.ts");
const REF = await import("../lib/starknet/referral.ts");

const STRK = C.STRK.address;
const PLAIN = "0x00" + "a1".repeat(31);
const ONCHAIN = "0x00" + "b2".repeat(31);
const CURVE_TOKEN = "0x00" + "c3".repeat(31);
const TAKER = "0x00" + "d4".repeat(31);
const NOW = 1_800_000_000;
const sel = (n) => BigInt(hash.getSelectorFromName(n));
const SEL = new Map(["decimals", "symbol", "name", "quote_swap", "position_of_token", "terms", "platform", "launch_count", "get_next_token_id", "get_launch", "get_curve", "receivers", "quote_buy_exact_in", "balance_of"].map((n) => [sel(n), n]));
const u = (v) => [E.hexFelt(BigInt(v) & ((1n << 128n) - 1n)), E.hexFelt(BigInt(v) >> 128n)];
const curve0 = CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote));
// the fee locker's live range as the mock reports it (the test can move it to the owner's new range)
const lockerMin = Number(process.env.SNAP_LOCKER_MIN ?? 100);
function call(addr, name, cd) {
  const a = BigInt(addr);
  if (name === "decimals") return ["0x12"];
  if (name === "symbol") return ["0x4d454d45"];
  if (name === "name") return ["0x4d656d65"];
  if (V6 && a === BigInt(V6.locker)) {
    if (name === "position_of_token") return [BigInt(cd[0]) === BigInt(ONCHAIN) ? "0x7" : "0x0"];
    if (name === "terms") return ["0x0", "0x64"]; // a 1% on-chain platform fee (an existing launch)
    if (name === "platform") return [FEE, E.hexFelt(lockerMin), "0x258"];
    if (name === "launch_count") return ["0x17"];
  }
  if (name === "get_next_token_id") return ["0x1"];
  if (name === "quote_swap") {
    const amt = BigInt(cd[cd.length - 2]);
    const tokenIn = BigInt(cd[cd.length - 3]);
    return tokenIn === BigInt(cd[0]) ? [E.hexFelt(amt), "0x0", E.hexFelt(2n * amt), "0x1"] : [E.hexFelt(2n * amt), "0x1", E.hexFelt(amt), "0x0"];
  }
  if (a === BigInt(CP.CURVE.pad) && BigInt(cd[0] ?? 0) === BigInt(CURVE_TOKEN)) {
    if (name === "get_launch") return ["0x1", TAKER, STRK, E.hexFelt(NOW - 3600), "0x64", "0x1e", "0x1f40", ...u(CP.CURVE.defaultVirtualQuote), "0x0", "0x0", ...u(0), "0x0", "0x0", "0x0", "0x0", TAKER];
    if (name === "get_curve") return [...u(curve0.virtualTokenReserves), ...u(curve0.virtualQuoteReserves), ...u(curve0.realTokenReserves), ...u(curve0.realQuoteReserves), ...u(CP.TOTAL_SUPPLY), "0x0", "0x0"];
    if (name === "receivers") return [TAKER, "0x0", TAKER, "0x0", "0x0", "0x0"];
    if (name === "quote_buy_exact_in") { const amt = BigInt(cd[1]); return [...u(amt * 1000n), ...u(amt), ...u(amt / 100n), ...u(amt * 3n / 1000n), ...u(0), ...u(amt)]; }
  }
  return null;
}
const classes = new Map([[BigInt(V2.locker), V2.lockerClass], ...(V6 ? [[BigInt(V6.locker), V6.lockerClass]] : [])]);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init) => {
  const body = init?.body && /^\s*\{/.test(String(init.body)) ? JSON.parse(init.body) : null;
  if (/avnu\.fi\/swap\/v3\/quotes/.test(String(url)) && !body?.jsonrpc) return json([{ buyAmount: "0x16b48" }]);
  if (!body?.jsonrpc) return json({ error: "offline" }, 404);
  const ok = (result) => json({ jsonrpc: "2.0", id: body.id, result });
  const err = (code, message) => json({ jsonrpc: "2.0", id: body.id, error: { code, message } });
  if (body.method === "starknet_getClassHashAt") {
    const a = BigInt(body.params.contract_address);
    if (a === BigInt(CP.CURVE.pad)) return ok(CP.CURVE.padClass);
    const c = classes.get(a);
    return c ? ok(c) : err(20, "Contract not found");
  }
  if (body.method === "starknet_getClass") return ok({});
  if (body.method === "starknet_getNonce") return err(20, "Contract not found");
  if (body.method === "starknet_getBlockWithTxHashes") return ok({ timestamp: NOW });
  if (body.method === "starknet_call") {
    const r = body.params.request;
    const res = call(r.contract_address, SEL.get(BigInt(r.entry_point_selector)), r.calldata);
    return res ? ok(res) : err(40, "Contract error");
  }
  return err(40, "unsupported");
};

const big = (_k, v) => (typeof v === "bigint" ? `${v}n` : v);
const calls = (cs) => cs.map((c) => ({ to: E.snAddress(c.contract_address), fn: c.entry_point, cd: c.calldata.map((x) => E.hexFelt(BigInt(x))) }));
const swapOf = async (buy, amount, opts = {}) => {
  const p = await SW.planSwap({ taker: TAKER, sell: STRK, buy, amount, slippageBps: 100, quoteOnly: true }, { only: "ekubo", ...opts });
  return { route: p.route, platformFee: p.platformFee, onchainPlatformBps: p.onchainPlatformBps ?? null, buy: p.buy, calls: calls(p.calls) };
};
const fakeCurve = () => ({
  pad: CP.CURVE.pad,
  launch: { protocolFeeBps: 100, creatorFeeBps: 30, launchFeeBps: 0, launchFeeWindow: 0, createdAt: NOW - 3600, allowlistWindow: 0, maxBuyTokens: "0", maxBuyWindow: 0 },
  curve: { virtualTokenReserves: String(curve0.virtualTokenReserves), virtualQuoteReserves: String(curve0.virtualQuoteReserves), realTokenReserves: String(curve0.realTokenReserves), realQuoteReserves: String(curve0.realQuoteReserves), complete: false, migrated: false },
});
const wallets = (n, strk) => Array.from({ length: n }, (_, i) => ({ to: "0x00" + (i + 1).toString(16).padStart(62, "e"), strk }));
// a plan's own fields minus what varies run to run (timestamps)
const launchOf = async (form) => {
  const p = await L.planLaunch(form);
  return { token: p.token, platformFee: p.platformFee ?? null, onchainFee: p.onchainFee ?? null, price: p.price, calls: calls(p.calls) };
};
const form = { creator: "0x00" + "7".repeat(62), name: "Snap Coin", symbol: "SNAP", supply: 1_000_000_000, poolPct: 80, quote: "USDC", startMcapUsd: 5_000, devBuy: "25", expectV2: true, salt: "0x5" };

const amount = 100n * 10n ** 18n;
const out = {
  constants: {
    SN_SWAP_FEE_BPS: C.SN_SWAP_FEE_BPS, DEFAULT_ONCHAIN_PLATFORM_FEE_BPS: C.DEFAULT_ONCHAIN_PLATFORM_FEE_BPS, MAX_ONCHAIN_PLATFORM_FEE_BPS: C.MAX_ONCHAIN_PLATFORM_FEE_BPS,
    STARKPAD_FEE_BPS: F.STARKPAD_FEE_BPS, STARKPAD_SUPPLY_BPS: F.STARKPAD_SUPPLY_BPS, STARKPAD_SWAP_FEE_BPS: F.STARKPAD_SWAP_FEE_BPS,
    BRIDGE_FEE_BPS: BF.BRIDGE_FEE_BPS, BRIDGE_FEE_CAP_BPS: BF.BRIDGE_FEE_CAP_BPS, SN_REFERRAL_PCT: REF.SN_REFERRAL_PCT,
    curve: { protocolFeeBps: CP.CURVE.protocolFeeBps, creatorFeeBps: CP.CURVE.creatorFeeBps, lpCreatorShareBps: CP.CURVE.lpCreatorShareBps },
    v6: V6 ? { minBps: V6.minBps, maxBps: V6.maxBps, defaultBps: V6.defaultBps } : null,
    tiers: Object.fromEntries(Object.entries(C.LAUNCH_TIERS).map(([k, t]) => [k, { fee: String(t.fee), tickSpacing: t.tickSpacing }])),
    feeKey: [["1", 0, C.DEFAULT_ONCHAIN_PLATFORM_FEE_BPS], ["0.3", 0, C.DEFAULT_ONCHAIN_PLATFORM_FEE_BPS], ["1", 200, 100], ["0.3", 0, 20]].map(([t, x, p]) => ({ t, x, p, ...C.launchFeeKey(t, x, p) })),
  },
  server: {
    feeConfig: F.feeConfig(), swapFeeBps: F.swapFeeBps(), appSwapFee: F.appSwapFee(), supplyShareBps: F.supplyShareBps(),
    swapFeeForPlain: await F.swapFeeFor([STRK, PLAIN]), swapFeeForOnchain: await F.swapFeeFor([STRK, ONCHAIN]),
    bundleAppFee: F.bundleAppFee(3n * 10n ** 19n + 7n, TAKER), bundleAppFeeDust: F.bundleAppFee(33n, TAKER),
  },
  bridge: {
    bps: BF.bridgeFeeBps(F.feeConfig().bps, BF.starknetRecipientOk(F.feeConfig().starknet)),
    of1000Usdc: BF.bridgeFeeOf(1000n * 10n ** 6n, BF.bridgeFeeBps(F.feeConfig().bps, true)),
    of1Eth: BF.bridgeFeeOf(10n ** 18n, BF.bridgeFeeBps(F.feeConfig().bps, true)),
    line: BF.bridgeFeeLine(BF.bridgeFeeBps(F.feeConfig().bps, true), "10", "USDC", 0.1),
    arrivalSwap: await swapOf(PLAIN, "100", { bridgeFee: true }),
  },
  swaps: {
    plain100: await swapOf(PLAIN, "100"),
    plainDust: await swapOf(PLAIN, "0.000000000000000033"),
    onchain100: V6 ? await swapOf(ONCHAIN, "100") : null,
    curveBuy: await CV.planCurveTrade({ taker: TAKER, token: CURVE_TOKEN, side: "buy", amount: "100", slippageBps: 200 }).then((p) => ({ calls: calls(p.calls), appFee: p.appFee ?? null })),
  },
  bundles: {
    curveBundle: await CV._test.planCurveBundle(TAKER, CURVE_TOKEN, fakeCurve(), wallets(3, 10n ** 19n).concat([{ to: "0x00" + "f".repeat(62), strk: 12_345_678_901_234_567n }]), 0, 300).then((p) => ({ calls: calls(p.calls), appFee: p.appFee, cost: p.cost, spend: p.spend })),
  },
  launches: {
    direct: await launchOf(form),
    directTier03: await launchOf({ ...form, tier: "0.3" }),
  },
  whitepaper: WP.starknetFees().rows.map((r) => ({ key: r.key, value: r.value, bps: r.bps ?? null, who: r.who })),
  appFeeOf100: String(AF.appFeeOf(amount, C.SN_SWAP_FEE_BPS)),
};
process.stdout.write(JSON.stringify(out, big, 1) + "\n");
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(0);
