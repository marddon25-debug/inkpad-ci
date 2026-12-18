// TESTNET REHEARSAL (real transactions) of the Starknet market that moves exactly as its Arc home pool: the Cairo port
// (web/cairo/oracle_pool, UniOracleExtension) on Starknet Sepolia, driven by the SAME keeper as Robinhood
// (script/hook-keeper.mjs, its Starknet driver script/hook-keeper-starknet.mjs). Home = the Arc Testnet pool of
// script/oracle-hook-testnet-v3.mjs (crosschain/oracle-hook-testnet-v3.json), replayed through Arc Testnet's UR.
// Checks, each asserted: every Starknet fill (path B, `trade`) replayed on Arc leaves both on the SAME sqrtPrice / tick /
// liquidity, and the replay's FeeTaken equals the fill's home_fee; concurrent Arc + Starknet trades: worst gap and close
// time; keeper down -> refused after max_age (real seconds); a leaked pusher push -> halted + paused (last: unpausing
// is the hook owner's, so a rerun needs the owner's set_paused(false)).
// Keys: ~/.config/unipad/oracle-starknet-{pusher,guardian,trader}-sepolia.key (OZ 0.8.1 accounts; the trader is created
// and funded from the guardian), ~/.config/unipad/keeper-testnet.key (Arc replays), launchpad/.env.testnet.local
// DEPLOYER_PRIVATE_KEY (the Arc trader). State: crosschain/oracle-hook-starknet-sepolia.json
//   SN_HOOK=0x… SN_FROM_BLOCK=… [SN_RATE=raw tUSDC per 1e18 fri ×1e18] node script/oracle-hook-starknet-sepolia.mjs
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseUnits, encodeAbiParameters, keccak256, decodeEventLog } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");
const { RpcProvider, Account, ec, hash: snHash, num, stark } = req("starknet");
const { createHookKeeper, encodeReplay } = await import("./hook-keeper.mjs");
const { decodeFill } = await import("./hook-keeper-starknet.mjs");

const stateFile = path.join(contracts, "crosschain/oracle-hook-starknet-sepolia.json");
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const save = () => writeFileSync(stateFile, js(st));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const signed = (f) => { const v = BigInt(f); return v > P / 2n ? v - P : v; };
const u256 = (x) => [(BigInt(x) & ((1n << 128n) - 1n)).toString(), (BigInt(x) >> 128n).toString()];

// ── Arc Testnet home (from the Robinhood rehearsal) ──
const ARC = 5042002;
const ARC_RPC = ["https://rpc.testnet.arc.io"];
const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const v3 = JSON.parse(readFileSync(path.join(contracts, "crosschain/oracle-hook-testnet-v3.json"), "utf8"));
const A = v3.arc;
const tokenIs0 = A.token.toLowerCase() < A.quote.toLowerCase();
const key = tokenIs0 ? { currency0: A.token, currency1: A.quote, fee: 0, tickSpacing: 60, hooks: A.feeHook } : { currency0: A.quote, currency1: A.token, fee: 0, tickSpacing: 60, hooks: A.feeHook };
const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
const SV = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const FEE_EV = parseAbi(["event FeeTaken(bytes32 indexed id, address indexed token, address currency, uint256 toPlatform, uint256 toCreator)"]);
const arcChain = defineChain({ id: ARC, name: "arc-testnet", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: ARC_RPC } } });
const arc = createPublicClient({ chain: arcChain, transport: http(ARC_RPC[0], { retryCount: 5, retryDelay: 1000 }), pollingInterval: 300 });
const D = privateKeyToAccount(readFileSync(path.resolve(contracts, "../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const K_KEY = readFileSync(path.join(homedir(), ".config/unipad/keeper-testnet.key"), "utf8").trim();
const arcState = async () => { const [[sp, tick], L] = await Promise.all([arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };

// ── Starknet Sepolia ──
const SN_RPC = process.env.STARKNET_SEPOLIA_RPC || "https://starknet-sepolia-rpc.publicnode.com";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const OZ = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564";
const HOOK = (process.env.SN_HOOK ?? st.hook ?? "").toLowerCase();
if (!HOOK) throw new Error("SN_HOOK=<the Starknet extension address> (and SN_FROM_BLOCK)");
if (st.hook && st.hook !== HOOK) st.fromBlock = undefined; // a new market: its own deploy block
st.hook = HOOK;
st.fromBlock = process.env.SN_FROM_BLOCK ?? st.fromBlock;
// SN_SCALE: trade sizes x this (a trader short of test STRK)
const SCALE = BigInt(Math.round(Number(process.env.SN_SCALE ?? "1") * 1000));
const sz = (x) => (x * SCALE) / 1000n;
const RATE = BigInt(process.env.SN_RATE ?? st.rate ?? (15n * 10n ** 4n * 10n ** 18n).toString()); // $0.15 per STRK (fixed on testnet)
st.rate = RATE.toString();
save();
const provider = new RpcProvider({ nodeUrl: SN_RPC });
const keyFile = (n) => path.join(homedir(), `.config/unipad/oracle-starknet-${n}-sepolia.key`);
const loadKey = (n) => JSON.parse(readFileSync(keyFile(n), "utf8"));
const acct = (k) => new Account({ provider, address: k.address, signer: k.key });
const pusherK = loadKey("pusher"), guardianK = loadKey("guardian");
const guardian = acct(guardianK);
const call = async (entrypoint, calldata = [], contractAddress = HOOK) => (await provider.callContract({ contractAddress, entrypoint, calldata }, "latest")).map(BigInt);
const exec = async (a, calls, ok = true) => {
  // a call the sequencer's simulation refuses never goes out: recorded as refused, with the reason
  const r = await a.execute(calls).catch((e) => { if (ok) throw e; return { refused: String(e.message ?? e).match(/'[A-Za-z:| ]+'|0x[0-9a-f]{6,}\s*\('[^']+'\)/)?.[0] ?? String(e.message).slice(0, 200) }; });
  if (r.refused) return { hash: null, rc: { execution_status: "REFUSED_AT_SIMULATION", revert_reason: r.refused } };
  const rc = await provider.waitForTransaction(r.transaction_hash, { retryInterval: 1000 }).catch((e) => ({ execution_status: "REVERTED", revert_reason: e.message }));
  if (ok) assert.equal(rc.execution_status, "SUCCEEDED", `${calls[0].entrypoint} reverted ${r.transaction_hash}: ${rc.revert_reason ?? ""}`);
  return { hash: r.transaction_hash, rc };
};

// the trader: an OZ account funded from the guardian (40 STRK)
if (!existsSync(keyFile("trader"))) {
  const pk = stark.randomAddress();
  const pub = ec.starkCurve.getStarkKey(pk);
  writeFileSync(keyFile("trader"), JSON.stringify({ key: pk, address: num.toHex(snHash.calculateContractAddressFromHash(pub, OZ, [pub], 0)), classHash: OZ, salt: pub }), { mode: 0o600 });
}
const traderK = loadKey("trader");
const trader = acct(traderK);
const deployed = await provider.getClassHashAt(traderK.address).then(() => true).catch(() => false);
if (!deployed) {
  const [bal] = await call("balance_of", [traderK.address], STRK);
  if (bal < 30n * 10n ** 18n) await exec(guardian, [{ contractAddress: STRK, entrypoint: "transfer", calldata: [traderK.address, ...u256(40n * 10n ** 18n)] }]);
  const r = await trader.deployAccount({ classHash: OZ, constructorCalldata: [traderK.salt], addressSalt: traderK.salt });
  await provider.waitForTransaction(r.transaction_hash);
  log("trader account deployed", traderK.address);
}
const [TOKEN] = await call("token");
const tokenAddr = num.toHex(TOKEN);
st.approvedFor ??= [];
if (!st.approvedFor.includes(HOOK)) {
  await exec(trader, [STRK, tokenAddr].map((t) => ({ contractAddress: t, entrypoint: "approve", calldata: [HOOK, ...u256((1n << 256n) - 1n)] })));
  st.approvedFor.push(HOOK); save();
}
// Starknet reads: Live = (u256 sqrt, i32 tick, u128 liquidity); Home + mirrored at felt 4, pushed_at 5; Limits max_age felt 6
const snLive = async () => { const r = await call("live"); return { sp: r[0] + (r[1] << 128n), tick: Number(signed(r[2])), L: r[3] }; };
const snHome = async () => { const r = await call("home"); return { sp: r[0] + (r[1] << 128n), tick: Number(signed(r[2])), L: r[3], mirrored: Number(r[4]), pushedAt: Number(r[5]) }; };
const snFills = async () => Number((await call("fills"))[0]);
const limits = await call("limits");
const maxAge = Number(limits[6]);
log("Starknet hook", HOOK, "token", tokenAddr, "max_age", maxAge, "s; limits", limits.join(","));

// ── the keeper: Arc home + the Starknet pool ──
// HOOK_KEEPER_STATE_DIR: resume an interrupted run (its record of what was replayed on Arc)
const stateDir = process.env.HOOK_KEEPER_STATE_DIR || mkdtempSync(path.join(tmpdir(), "hook-keeper-sn-"));
const keeper = await createHookKeeper({
  home: { chainId: ARC, rpc: ARC_RPC, token: A.token, key, stateView: STATE_VIEW, ur: ARC_UR, poolManager: PM },
  pools: [{ kind: "starknet", chainId: "starknet-sepolia", rpc: [SN_RPC], hook: HOOK, fromBlock: st.fromBlock, rateFixed: RATE.toString() }],
  starknetPusher: { address: pusherK.address, key: pusherK.key }, starknetGuardian: { address: guardianK.address, key: guardianK.key },
  live: true, keeperKey: K_KEY, stateDir, heartbeatS: 20, mirrorToleranceBps: 50,
  log: (...a) => { if (process.env.VERBOSE) log("[keeper]", ...a); },
});
if (keeper.st.halted[HOOK]) { log("ALERT the keeper halted at start-up:", keeper.st.halted[HOOK]); process.exit(2); }
const settle = async (max = 120) => {
  for (let i = 0; i < max; i++) {
    await keeper.tick();
    const [f, h, a] = await Promise.all([snFills(), snHome(), arcState()]);
    if (f === h.mirrored && !keeper.st.pending[HOOK] && h.sp === a.sp && h.L === a.L) return;
    await sleep(1000);
  }
  throw new Error("the keeper did not settle");
};
await settle();
const run = { at: new Date().toISOString(), rows: [] };

const snTrade = async (isBuy, exactIn, amount, ok = true) => {
  const q = await call("quote", [isBuy ? "1" : "0", exactIn ? "1" : "0", ...u256(amount)]).catch(() => null);
  const limit = !q ? (exactIn ? 0n : (1n << 255n)) : exactIn ? ((q[2] + (q[3] << 128n)) * 99n) / 100n : ((q[0] + (q[1] << 128n)) * 101n) / 100n;
  return exec(trader, [{ contractAddress: HOOK, entrypoint: "trade", calldata: [isBuy ? "1" : "0", exactIn ? "1" : "0", ...u256(amount), ...u256(limit), traderK.address] }], ok);
};
const fillOf = (rc) => rc.events.filter((e) => num.toHex(e.from_address) === num.toHex(HOOK) && BigInt(e.keys[0]) === BigInt(snHash.getSelectorFromName("Fill"))).map((e) => decodeFill({ ...e, block_number: rc.block_number ?? 0 }))[0];

// ONLY_FAILURES=1: skip 1-2 (rerun just the failure checks)
const ONLY_FAILURES = process.env.ONLY_FAILURES === "1";
// ── 1. each Starknet fill, replayed on Arc by the keeper: one state after the push; the same fee ──
if (!ONLY_FAILURES) {
  const E = 10n ** 18n;
  const plan = [[true, true, 8n * E], [false, true, 5_000n * E], [true, false, 6_000n * E], [false, false, 4n * E], [true, true, 15n * E], [false, true, 9_000n * E]].map(([b, x, a]) => [b, x, sz(a)]);
  for (const [isBuy, exactIn, amount] of plan) {
    const t0 = performance.now();
    const { hash, rc } = await snTrade(isBuy, exactIn, amount);
    const fillMs = Math.round(performance.now() - t0);
    const fill = fillOf(rc);
    const t1 = performance.now();
    await settle();
    const ms = Math.round(performance.now() - t1);
    const [h, a] = await Promise.all([snLive(), arcState()]);
    const replay = JSON.parse(readFileSync(path.join(stateDir, "hook-ledger.jsonl"), "utf8").trim().split("\n").filter((x) => x.includes('"replay"')).pop());
    const rrc = await arc.getTransactionReceipt({ hash: replay.hash });
    const fees = rrc.logs.map((l) => { try { return decodeEventLog({ abi: FEE_EV, ...l }); } catch { return null; } }).filter(Boolean).map((x) => x.args.toPlatform + x.args.toCreator);
    const aSynced = (await call("a_synced"))[0] === 1n;
    const row = { id: fill.id, isBuy, exactIn, aSynced, snTx: hash, arcReplay: replay.hash, fillConfirmMs: fillMs, replayAndPushMs: ms, sameSqrtPrice: h.sp === a.sp, sameTick: h.tick === a.tick, sameLiquidity: h.L === a.L, fillHomeFee: fill.homeFee, arcFeeTaken: fees[fees.length - 1] ?? null };
    run.rows.push(row);
    log(`fill #${row.id} ${isBuy ? "buy" : "sell"} ${exactIn ? "exact-in" : "exact-out"}: confirmed ${fillMs} ms; replayed + pushed ${ms} ms; same state ${row.sameSqrtPrice && row.sameTick && row.sameLiquidity}; path A synced ${aSynced}; fee ${row.fillHomeFee} = ${row.arcFeeTaken}`);
    assert.equal(h.sp, a.sp, "the same sqrtPrice");
    assert.equal(h.tick, a.tick, "the same tick");
    assert.equal(h.L, a.L, "the same liquidity");
    assert.equal(fees[fees.length - 1], fill.homeFee, "Arc's fee on the replay = the fee the Starknet fill was charged");
  }
}

// ── 2. concurrency: an Arc trader and Starknet trades in the same seconds; the keeper looping ──
if (!ONLY_FAILURES) {
  let stop = false;
  const samples = [];
  const usd = (sp) => { const s = Number(sp) / 2 ** 96; return (tokenIs0 ? s * s : 1 / (s * s)) * 1e12; };
  const loop = (async () => { while (!stop) { await keeper.tick().catch(() => {}); await sleep(500); } })();
  const sampler = (async () => { while (!stop) { const [h, a] = await Promise.all([snLive(), arcState()]).catch(() => [null, null]); if (h) samples.push({ t: Date.now(), gap: usd(h.sp) / usd(a.sp) - 1 }); await sleep(700); } })();
  const arcW = createWalletClient({ chain: arcChain, account: D, transport: http(ARC_RPC[0]) });
  const arcTrader = (async () => {
    for (let i = 0; i < 6; i++) {
      const isBuy = i % 2 === 0;
      const { commands, inputs } = encodeReplay(key, [{ zeroForOne: isBuy ? !tokenIs0 : tokenIs0, exactIn: true, amount: isBuy ? parseUnits("2", 6) : 15_000n * 10n ** 18n, limit: 0n }], keeper.st.urV2 ?? false);
      await arcW.writeContract({ address: ARC_UR, abi: parseAbi(["function execute(bytes,bytes[],uint256) payable"]), functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 600)], gas: 800_000n }).then((h) => arc.waitForTransactionReceipt({ hash: h })).catch(() => {});
      await sleep(2000);
    }
  })();
  const snTrader = (async () => { for (let i = 0; i < 6; i++) { await snTrade(i % 2 === 0, true, sz(i % 2 === 0 ? 6n * 10n ** 18n : 4_000n * 10n ** 18n), false).catch(() => {}); await sleep(2000); } })();
  await Promise.all([arcTrader, snTrader]);
  await sleep(10_000);
  stop = true;
  await Promise.all([loop, sampler]);
  await settle();
  const g = samples.map((s) => ({ ...s, a: Math.abs(s.gap) }));
  const closes = [];
  for (let i = 0; i < g.length; i++) if (g[i].a > 1e-4 && (i === 0 || g[i - 1].a <= 1e-4)) { const j = g.findIndex((s, k) => k > i && s.a <= 1e-6); if (j > 0) closes.push(g[j].t - g[i].t); }
  closes.sort((x, y) => x - y);
  const [h, a] = await Promise.all([snLive(), arcState()]);
  run.concurrency = { samples: g.length, worstGapPct: Math.max(...g.map((s) => s.a)) * 100, p50GapPct: g.map((s) => s.a).sort((x, y) => x - y)[Math.floor(g.length / 2)] * 100, gapsOpened: closes.length, closeMs: closes.length ? { p50: closes[Math.floor(closes.length / 2)], max: closes[closes.length - 1] } : null, endSameSqrtPrice: h.sp === a.sp };
  log("concurrency:", js(run.concurrency));
  assert.equal(h.sp, a.sp, "after the flow: one price");
}

// ── 3. failures, live: oversized refused; keeper down -> refused after max_age; leaked pusher -> halted + paused ──
{
  const big = await snTrade(true, true, BigInt(limits[2]) + 10n ** 18n, false); // max_fill_quote + 1 STRK
  run.oversized = { status: big.rc.execution_status, reason: big.rc.revert_reason ?? null, tx: big.hash };
  assert.notEqual(big.rc.execution_status, "SUCCEEDED", "oversized: refused");
  // re-read home each time: a heartbeat push still in flight from the last tick lands later and resets pushed_at
  let h0;
  for (;;) { const [b, h] = await Promise.all([provider.getBlockWithTxHashes("latest"), snHome()]); h0 = h; if (Number(b.timestamp) > h.pushedAt + maxAge + 1) break; await sleep(3000); }
  const stale = await snTrade(true, true, 2n * 10n ** 18n, false);
  run.keeperDown = { pushedAt: h0.pushedAt, maxAge, status: stale.rc.execution_status, reason: stale.rc.revert_reason ?? null, tx: stale.hash };
  assert.notEqual(stale.rc.execution_status, "SUCCEEDED", "keeper down: refused");
  await settle();
  // the pusher key used OUTSIDE the keeper: a 1.5x price
  const h = await snHome();
  const t0 = Date.now();
  // the keeper's own pushes must have landed first (else the leak's nonce collides with one in flight)
  const pa = acct(pusherK);
  let leak, leakTries = [];
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 20 && BigInt(await provider.getNonceForAddress(pusherK.address, "latest")) !== BigInt(await pa.getNonce()); j++) await sleep(1500);
    leak = await exec(pa, [{ contractAddress: HOOK, entrypoint: "push_price", calldata: [...u256((h.sp * 3n) / 2n), (h.tick < 0 ? P + BigInt(h.tick) : BigInt(h.tick)).toString(), h.L.toString(), String(h.mirrored), ...u256(RATE), "0"] }], false);
    if (leak.hash) break;
    leakTries.push(leak.rc.revert_reason);
    await sleep(3000);
  }
  let paused = false;
  for (let i = 0; i < 60 && !(paused = (await call("paused"))[0] === 1n); i++) { await keeper.tick(); await sleep(1000); }
  run.leakedPusher = { leakTx: leak.hash, leakStatus: leak.rc.execution_status, refusedTries: leakTries, pausedAfterMs: Date.now() - t0, paused, halted: keeper.st.halted[HOOK] ?? null };
  log("failures:", js({ oversized: run.oversized, keeperDown: run.keeperDown, leakedPusher: run.leakedPusher }));
  assert.ok(paused, "the guardian paused");
}
st.runs = [...(st.runs ?? []), run];
save();
log("STARKNET ORACLE MARKET TESTNET REHEARSAL PASSED (the hook is now paused: the owner's set_paused(false) before a rerun)");
process.exit(0);
