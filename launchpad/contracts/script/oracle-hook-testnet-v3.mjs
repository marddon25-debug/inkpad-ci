// TESTNET REHEARSAL (real transactions) of the v4 market that moves exactly as its Arc home pool:
//  - home on ARC TESTNET (5042002): the canonical v4 PoolManager / StateView / Universal Router there, a pool whose fee
//    hook is the REAL src/arc/ArcDynFeeHook.sol (mined address via the deterministic deployer; registered by a stand-in
//    venue, test/crosschain/HookTestnetMocks.sol), a 6-dp test quote, several LP positions;
//  - the copy's market on ROBINHOOD TESTNET (46630): UniOracleHook on the canonical PoolManager (mined address via the
//    deterministic deployer), traded through v4-core's PoolSwapTest (no Universal Router deployed there);
//  - the real keeper (script/hook-keeper.mjs): pushes, exact replays through Arc Testnet's Universal Router, watchdog.
// Checks, each asserted: every Robinhood fill replayed on Arc leaves both on the SAME sqrtPrice / tick / liquidity, and
// the replay's fee (FeeTaken) equals the fill's homeFee; concurrent Arc trades + Robinhood trades: worst gap and close
// time; keeper down -> refused after maxAge (real seconds); a leaked pusher push -> halted + paused.
// Keys: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (owner, trader, platform), ~/.config/unipad/keeper-testnet.key
// (keeper + treasury), ~/.config/unipad/oracle-signer-testnet.key (pusher), ~/.config/unipad/oracle-guardian-testnet.key
// (guardian; created if missing). State: crosschain/oracle-hook-testnet-v3.json
//   HOOK_ARTIFACTS=<forge out with UniOracleHook, ArcDynFeeHook, HookTestnetMocks, PoolSwapTest, PoolModifyLiquidityTest> \
//     node --experimental-strip-types script/oracle-hook-testnet-v3.mjs
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, fallback, http, parseAbi, erc20Abi, parseEther, parseUnits, maxUint256, encodeDeployData, encodeAbiParameters, getContractAddress, keccak256, concat, pad, toHex, decodeEventLog } = req("viem");
const { privateKeyToAccount, generatePrivateKey } = req("viem/accounts");
const { createHookKeeper, HOOK_ABI, encodeReplay } = await import("./hook-keeper.mjs");

const OUT = process.env.HOOK_ARTIFACTS;
const art = (f, c) => JSON.parse(readFileSync(path.join(OUT, `${f}/${c}.json`), "utf8"));
const stateFile = path.join(contracts, "crosschain/oracle-hook-testnet-v3.json");
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const save = () => writeFileSync(stateFile, js(st));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ARC = 5042002, RH = 46630;
const RPC = { [ARC]: ["https://rpc.testnet.arc.io"], [RH]: ["https://rpc.testnet.chain.robinhood.com"] };
const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const DD = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const RATE = 3000n * 10n ** 6n * 10n ** 18n; // $3,000 per ETH (fixed on testnet)
const D = privateKeyToAccount(readFileSync(path.resolve(contracts, "../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const K_KEY = readFileSync(path.join(homedir(), ".config/unipad/keeper-testnet.key"), "utf8").trim();
const S_KEY = readFileSync(path.join(homedir(), ".config/unipad/oracle-signer-testnet.key"), "utf8").trim();
const gFile = path.join(homedir(), ".config/unipad/oracle-guardian-testnet.key");
if (!existsSync(gFile)) writeFileSync(gFile, generatePrivateKey(), { mode: 0o600 });
const G_KEY = readFileSync(gFile, "utf8").trim();
const KP = privateKeyToAccount(K_KEY), SG = privateKeyToAccount(S_KEY), GD = privateKeyToAccount(G_KEY);
const N = Object.fromEntries([ARC, RH].map((id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: RPC[id] } } });
  const transport = fallback(RPC[id].map((u) => http(u, { retryCount: 5, retryDelay: 1000 })));
  return [id, { chain, pub: createPublicClient({ chain, transport, pollingInterval: 300 }), w: (a) => createWalletClient({ chain, account: a, transport }) }];
}));
async function send(id, acct, r, ok = true) {
  const w = N[id].w(acct);
  const gas = r.gas ?? (r.abi ? await N[id].pub.estimateContractGas({ ...r, account: acct }).then((g) => (g * 13n) / 10n + 30_000n) : undefined);
  const hash = r.abi ? await w.writeContract({ ...r, account: acct, chain: N[id].chain, gas }) : await w.sendTransaction({ ...r, account: acct, chain: N[id].chain, gas });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (ok) assert.equal(rc.status, "success", `${r.functionName ?? "tx"} reverted ${hash}`);
  return rc;
}
const deploy = async (id, a, args = []) => (await send(id, D, { data: encodeDeployData({ abi: a.abi, bytecode: a.bytecode.object, args }) })).contractAddress;
async function mine(init, flags) {
  const ih = keccak256(init);
  for (let i = 0n; ; i++) {
    const salt = pad(toHex(i), { size: 32 });
    const addr = getContractAddress({ from: DD, salt, bytecodeHash: ih, opcode: "CREATE2" });
    if ((BigInt(addr) & 0x3fffn) === flags) return { salt, addr };
  }
}
const KEY_T = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }];
const idOf = (k) => keccak256(encodeAbiParameters(KEY_T, [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
const LP_ABI = parseAbi(["function modifyLiquidity((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, (int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt) params, bytes hookData) payable returns (int256)"]);
const SWAP_ABI = parseAbi(["function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, (bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params, (bool takeClaims,bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)"]);
const SV = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const FEE_EV = parseAbi(["event FeeTaken(bytes32 indexed id, address indexed token, address currency, uint256 toPlatform, uint256 toCreator)"]);
const P2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const HOOK_X = parseAbi(["function deposit(address c, uint256 amount) payable", "function setRoles(address pusher, address keeper, address guardian, address treasury)", "function paused() view returns (bool)", "function setPaused(bool)", "function inventory() view returns (uint256, uint256)"]);
const MIN_SQRT = 4295128740n, MAX_SQRT = 1461446703485210103287273052203988822378723970341n;

// ── 1. home on Arc Testnet: quote, launch token, venue, the REAL fee hook, the pool, LP positions ──
if (!st.arc) {
  log("Arc Testnet: deploying the home pool…");
  const a = {};
  a.quote = await deploy(ARC, art("HookTestnetMocks.sol", "TestnetToken"), ["tUSDC", 6, 10n ** 15n]);
  a.token = await deploy(ARC, art("HookTestnetMocks.sol", "TestnetLaunchToken"), [D.address]);
  a.venue = await deploy(ARC, art("HookTestnetMocks.sol", "TestnetVenue"));
  a.lp = await deploy(ARC, art("PoolModifyLiquidityTest.sol", "PoolModifyLiquidityTest"), [PM]);
  const fh = art("ArcDynFeeHook.sol", "ArcDynFeeHook");
  const init = encodeDeployData({ abi: fh.abi, bytecode: fh.bytecode.object, args: [PM, a.venue, D.address] });
  const { salt, addr } = await mine(init, (1n << 13n) | (1n << 6n) | (1n << 2n));
  await send(ARC, D, { to: DD, data: concat([salt, init]), gas: 6_000_000n });
  a.feeHook = addr;
  st.arc = a; save();
}
const A = st.arc;
const tokenIs0 = A.token.toLowerCase() < A.quote.toLowerCase();
const key = tokenIs0 ? { currency0: A.token, currency1: A.quote, fee: 0, tickSpacing: 60, hooks: A.feeHook } : { currency0: A.quote, currency1: A.token, fee: 0, tickSpacing: 60, hooks: A.feeHook };
const poolId = idOf(key);
if (!st.arcPool) {
  // 1 token = $0.0001: 1e16 raw tokens per raw quote unit (sqrt 1e8), inverted when the token is currency0
  const tick0 = Math.round(Math.log(1e16) / Math.log(1.0001));
  const t = Math.floor((tokenIs0 ? -tick0 : tick0) / 60) * 60;
  const sqrtP = BigInt(Math.floor(Math.sqrt(1.0001 ** t) * 2 ** 48)) * 2n ** 48n;
  await send(ARC, D, { address: A.venue, abi: parseAbi(["function open(address pm, address hook, (address,address,uint24,int24,address) key, address token, uint160 sqrtPriceX96, uint16[4] bps)"]), functionName: "open", args: [PM, A.feeHook, [key.currency0, key.currency1, 0, 60, key.hooks], A.token, sqrtP, [100, 100, 0, 0]] });
  for (const t2 of [A.quote, A.token]) await send(ARC, D, { address: t2, abi: erc20Abi, functionName: "approve", args: [A.lp, maxUint256] });
  const [, tk] = await N[ARC].pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] });
  const b = Math.floor(Number(tk) / 60) * 60;
  for (const [lo, hi, L] of [[-887220, 887220, 10n ** 17n], [b - 3000, b + 3000, 5n * 10n ** 17n], [b + 600, b + 2400, 2n * 10n ** 17n], [b - 2400, b - 600, 2n * 10n ** 17n]]) { // ≈ $8k of virtual depth: $1 trades move the price
    await send(ARC, D, { address: A.lp, abi: LP_ABI, functionName: "modifyLiquidity", args: [key, { tickLower: lo, tickUpper: hi, liquidityDelta: L, salt: pad("0x00", { size: 32 }) }, "0x"], gas: 1_500_000n });
  }
  st.arcPool = { poolId, tokenIs0 }; save();
}
const arcState = async () => { const [[sp, tick], L] = await Promise.all([N[ARC].pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), N[ARC].pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
log("Arc home pool", poolId, js(await arcState()));

// keeper float on Arc (quote + tokens) and gas; the deployer trades on Arc through the Universal Router too
if (!st.keeperFunded) {
  await send(ARC, D, { address: A.quote, abi: erc20Abi, functionName: "transfer", args: [KP.address, parseUnits("1000000", 6)] });
  await send(ARC, D, { address: A.token, abi: erc20Abi, functionName: "transfer", args: [KP.address, 10n ** 28n] });
  if ((await N[ARC].pub.getBalance({ address: KP.address })) < parseEther("0.08")) await send(ARC, D, { to: KP.address, value: parseEther("0.1") });
  for (const t of [A.quote, A.token]) {
    await send(ARC, D, { address: t, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] });
    await send(ARC, D, { address: PERMIT2, abi: P2, functionName: "approve", args: [t, ARC_UR, 2n ** 160n - 1n, 2 ** 48 - 1] });
  }
  st.keeperFunded = true; save();
}

// ── 2. the market on Robinhood Testnet: copy, router, the hook at a mined address, its pool, inventory ──
if (!st.rh) {
  log("Robinhood Testnet: deploying the hook market…");
  const r = {};
  r.copy = await deploy(RH, art("HookTestnetMocks.sol", "TestnetToken"), ["tCOPY", 18, 10n ** 33n]);
  r.router = await deploy(RH, art("PoolSwapTest.sol", "PoolSwapTest"), [PM]);
  const hk = art("UniOracleHook.sol", "UniOracleHook");
  const limits = { minFillQuote: 0n, maxFillTokens: 2n ** 128n - 1n, maxFillQuote: parseEther("0.002"), windowTokensOut: 2n ** 128n - 1n, windowQuoteOut: parseEther("0.01"), window: 600, maxAge: 30 };
  const init = encodeDeployData({ abi: hk.abi, bytecode: hk.bytecode.object, args: [PM, r.copy, D.address, SG.address, KP.address, KP.address, limits] });
  const { salt, addr } = await mine(init, (1n << 13n) | (1n << 11n) | (1n << 7n) | (1n << 3n));
  await send(RH, D, { to: DD, data: concat([salt, init]), gas: 9_000_000n });
  r.hook = addr; r.hookSalt = salt; r.fromBlock = (await N[RH].pub.getBlockNumber()).toString();
  st.rh = r; save();
}
const R = st.rh;
const rhKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: R.copy, fee: 0, tickSpacing: 60, hooks: R.hook };
if (!st.rhPool) {
  await send(RH, D, { address: PM, abi: parseAbi(["function initialize((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, uint160 sqrtPriceX96) returns (int24)"]), functionName: "initialize", args: [rhKey, 2n ** 96n] });
  await send(RH, D, { address: R.hook, abi: HOOK_X, functionName: "setRoles", args: [SG.address, KP.address, GD.address, KP.address] });
  await send(RH, D, { address: R.copy, abi: erc20Abi, functionName: "approve", args: [R.hook, maxUint256] });
  await send(RH, D, { address: R.hook, abi: HOOK_X, functionName: "deposit", args: [R.copy, 10n ** 31n] });
  await send(RH, D, { address: R.hook, abi: HOOK_X, functionName: "deposit", args: ["0x0000000000000000000000000000000000000000", parseEther("0.004")], value: parseEther("0.004") });
  await send(RH, D, { address: R.copy, abi: erc20Abi, functionName: "approve", args: [R.router, maxUint256] });
  for (const a of [SG.address, GD.address]) if ((await N[RH].pub.getBalance({ address: a })) < parseEther("0.0008")) await send(RH, D, { to: a, value: parseEther("0.001") });
  st.rhPool = true; save();
}
log("Robinhood hook", R.hook);

// ── 3. the keeper ──
const stateDir = mkdtempSync(path.join(tmpdir(), "hook-keeper-testnet-"));
const keeper = await createHookKeeper({
  home: { chainId: ARC, rpc: RPC[ARC], token: A.token, key, stateView: STATE_VIEW, ur: ARC_UR, poolManager: PM },
  pools: [{ chainId: RH, rpc: RPC[RH], hook: R.hook, fromBlock: R.fromBlock, rateFixed: RATE.toString() }],
  live: true, pusherKey: S_KEY, keeperKey: K_KEY, guardianKey: G_KEY, stateDir, heartbeatS: 10, mirrorToleranceBps: 50,
  log: (...a) => { if (process.env.VERBOSE) log("[keeper]", ...a); },
});
if (keeper.st.halted[R.hook]) {
  // an earlier interrupted run left fills: check them on Arc by hand -> here, accept the keeper's own record
  log("ALERT the keeper halted at start-up:", keeper.st.halted[R.hook]);
  process.exit(2);
}
const hookLive = () => N[RH].pub.readContract({ address: R.hook, abi: HOOK_ABI, functionName: "live" });
const hookHome = () => N[RH].pub.readContract({ address: R.hook, abi: HOOK_ABI, functionName: "home" });
const settle = async (max = 90) => { for (let i = 0; i < max; i++) { await keeper.tick(); const [f, h, a] = await Promise.all([N[RH].pub.readContract({ address: R.hook, abi: HOOK_ABI, functionName: "fills" }), hookHome(), arcState()]); if (f === h[3] && !keeper.st.pending[R.hook] && h[0] === a.sp && h[2] === a.L) return; await sleep(500); } throw new Error("the keeper did not settle"); };
await settle();
const run = { at: new Date().toISOString(), rows: [] };

const rhSwap = async (isBuy, exactIn, amount, ok = true) => send(RH, D, {
  address: R.router, abi: SWAP_ABI, functionName: "swap", value: isBuy ? parseEther("0.0021") : 0n, gas: 1_200_000n,
  args: [rhKey, { zeroForOne: isBuy, amountSpecified: exactIn ? -amount : amount, sqrtPriceLimitX96: isBuy ? MIN_SQRT : MAX_SQRT }, { takeClaims: false, settleUsingBurn: false }, "0x"],
}, ok);

// ── 4. each Robinhood fill, replayed on Arc by the keeper: one state after the push; the same fee ──
{
  // sizes ≈ $1-5 (the test inventory is 0.004 ETH): token amounts at $0.0001
  const plan = [[true, true, parseEther("0.0005")], [false, true, 15_000n * 10n ** 18n], [true, false, 10_000n * 10n ** 18n], [false, false, parseEther("0.0003")], [true, true, parseEther("0.0015")], [false, true, 25_000n * 10n ** 18n]];
  for (const [isBuy, exactIn, amount] of plan) {
    const t0 = performance.now();
    const rc = await rhSwap(isBuy, exactIn, amount);
    const fillMs = Math.round(performance.now() - t0);
    const fill = rc.logs.map((l) => { try { return decodeEventLog({ abi: HOOK_ABI, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Fill").args;
    const t1 = performance.now();
    await settle();
    const ms = Math.round(performance.now() - t1);
    const [h, a] = await Promise.all([hookLive(), arcState()]);
    // the replay's FeeTaken on Arc = the fill's homeFee
    const replay = JSON.parse(readFileSync(path.join(stateDir, "hook-ledger.jsonl"), "utf8").trim().split("\n").map((x) => x).filter((x) => x.includes('"replay"')).pop());
    const rrc = await N[ARC].pub.getTransactionReceipt({ hash: replay.hash });
    const fees = rrc.logs.map((l) => { try { return decodeEventLog({ abi: FEE_EV, ...l }); } catch { return null; } }).filter(Boolean).map((x) => x.args.toPlatform + x.args.toCreator);
    const row = { id: Number(fill.id), isBuy, exactIn, rhTx: rc.transactionHash, arcReplay: replay.hash, fillConfirmMs: fillMs, replayAndPushMs: ms, sameSqrtPrice: h[0] === a.sp, sameTick: Number(h[1]) === a.tick, sameLiquidity: h[2] === a.L, fillHomeFee: fill.homeFee, arcFeeTaken: fees[fees.length - 1] ?? null };
    run.rows.push(row);
    log(`fill #${row.id} ${isBuy ? "buy" : "sell"} ${exactIn ? "exact-in" : "exact-out"}: confirmed ${fillMs} ms; replayed + pushed ${ms} ms; same state ${row.sameSqrtPrice && row.sameTick && row.sameLiquidity}; fee ${row.fillHomeFee} = ${row.arcFeeTaken}`);
    assert.equal(h[0], a.sp, "the same sqrtPrice");
    assert.equal(Number(h[1]), a.tick, "the same tick");
    assert.equal(h[2], a.L, "the same liquidity");
    assert.equal(fees[fees.length - 1], fill.homeFee, "Arc's fee on the replay = the fee the Robinhood fill was charged");
  }
}

// ── 5. concurrency: an Arc trader and Robinhood trades in the same seconds; the keeper looping ──
{
  let stop = false;
  const samples = [];
  const usd = (sp) => { const s = Number(sp) / 2 ** 96; return (tokenIs0 ? s * s : 1 / (s * s)) * 1e12; };
  const loop = (async () => { while (!stop) { await keeper.tick().catch(() => {}); await sleep(400); } })();
  const sampler = (async () => { while (!stop) { const [h, a] = await Promise.all([hookLive(), arcState()]).catch(() => [null, null]); if (h) samples.push({ t: Date.now(), gap: usd(h[0]) / usd(a.sp) - 1 }); await sleep(500); } })();
  const arcTrader = (async () => {
    for (let i = 0; i < 6; i++) {
      const isBuy = i % 2 === 0;
      const { commands, inputs } = encodeReplay(key, [{ zeroForOne: isBuy ? !tokenIs0 : tokenIs0, exactIn: true, amount: isBuy ? parseUnits("2", 6) : 15_000n * 10n ** 18n, limit: 0n }], keeper.st.urV2 ?? false);
      await send(ARC, D, { address: ARC_UR, abi: parseAbi(["function execute(bytes,bytes[],uint256) payable"]), functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 600)], gas: 800_000n }, false).catch(() => {});
      await sleep(1500);
    }
  })();
  const rhTrader = (async () => { for (let i = 0; i < 6; i++) { await rhSwap(i % 2 === 0, true, i % 2 === 0 ? parseEther("0.0004") : 10_000n * 10n ** 18n, false).catch(() => {}); await sleep(1700); } })();
  await Promise.all([arcTrader, rhTrader]);
  await sleep(8000);
  stop = true;
  await Promise.all([loop, sampler]);
  await settle();
  const g = samples.map((s) => ({ ...s, a: Math.abs(s.gap) }));
  const closes = [];
  for (let i = 0; i < g.length; i++) if (g[i].a > 1e-4 && (i === 0 || g[i - 1].a <= 1e-4)) { const j = g.findIndex((s, k) => k > i && s.a <= 1e-6); if (j > 0) closes.push(g[j].t - g[i].t); }
  closes.sort((x, y) => x - y);
  const [h, a] = await Promise.all([hookLive(), arcState()]);
  run.concurrency = { samples: g.length, worstGapPct: Math.max(...g.map((s) => s.a)) * 100, gapsOpened: closes.length, closeMs: closes.length ? { p50: closes[Math.floor(closes.length / 2)], max: closes[closes.length - 1] } : null, endSameSqrtPrice: h[0] === a.sp };
  log("concurrency:", js(run.concurrency));
  assert.equal(h[0], a.sp, "after the flow: one price");
}

// ── 6. failures, live: keeper down -> refused after maxAge (real seconds); leaked pusher -> halted + paused ──
{
  const [, , , , pushedAt] = await hookHome();
  for (;;) { const b = await N[RH].pub.getBlock(); if (Number(b.timestamp) > Number(pushedAt) + 31) break; await sleep(2000); }
  const stale = await rhSwap(true, true, parseEther("0.0001"), false);
  run.keeperDown = { tradeAfterMaxAge: stale.status, tx: stale.transactionHash };
  assert.equal(stale.status, "reverted", "keeper down: refused");
  await settle();
  const h = await hookHome();
  const t0 = Date.now();
  const leak = await send(RH, SG, { address: R.hook, abi: HOOK_ABI, functionName: "pushPrice", args: [(h[0] * 3n) / 2n, h[1], h[2], h[3], RATE], gas: 600_000n }, false);
  for (let i = 0; i < 40 && !(await N[RH].pub.readContract({ address: R.hook, abi: HOOK_X, functionName: "paused" })); i++) { await keeper.tick(); await sleep(500); }
  const paused = await N[RH].pub.readContract({ address: R.hook, abi: HOOK_X, functionName: "paused" });
  run.leakedPusher = { leakTx: leak.transactionHash, pausedAfterMs: Date.now() - t0, paused, halted: keeper.st.halted[R.hook] ?? null };
  log("failures:", js({ keeperDown: run.keeperDown, leakedPusher: run.leakedPusher }));
  assert.ok(paused, "the guardian paused");
  // reset for the next rehearsal: the owner unpauses and re-pushes the true state with the next run's keeper
  await send(RH, D, { address: R.hook, abi: HOOK_X, functionName: "setPaused", args: [false] });
}
st.runs = [...(st.runs ?? []), run];
save();
log("ORACLE HOOK TESTNET (v3) REHEARSAL PASSED");
process.exit(0);
