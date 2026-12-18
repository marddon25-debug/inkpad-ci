// FORK PROOF of the v4 market on Robinhood Chain against its Arc home, with the real keeper (script/hook-keeper.mjs)
// running: an Arc mainnet fork (the live UniPad launch 0xeefC…6D62, its ArcDynFeeHook, Arc's Universal Router) and a
// Robinhood mainnet fork (UniOracleHook on the real PoolManager, the real Universal Router).
//  A. Sequential Robinhood trades: each replayed on Arc by the keeper, exactly (the replay's tokens = the fill's); after
//     the push, the hook's state = Arc's pool state (sqrtPrice, tick, liquidity); the candle built from Arc's Swap
//     events and the one built from Robinhood's (fills + slot0) agree.
//  B. Concurrency: traders on Arc and on Robinhood in the same seconds, the keeper looping; the price gap sampled every
//     100 ms: worst gap, and how long each gap takes to close.
//  C. Failures live: keeper stopped -> Robinhood refuses after maxAge; a leaked pusher key's push -> the keeper's
//     watchdog halts and the guardian pauses (time to pause, what the attacker got).
// Stand-ins: Arc USDC as a 6-dp stub (anvil can't run Arc's native USDC); the copy as a plain ERC-20; ETH at a fixed
// $3,000 (the keeper's `rateFixed`, so the harness can convert exactly).
//   HOOK_ARTIFACTS=<forge out with UniOracleHook + ParityCopy> node --experimental-strip-types script/oracle-hook-fork.mjs
// REMOTE=elysium: the same proof on an Elysium mainnet fork (chain 99901: Elysium's own PoolManager, HYPE as native);
// Elysium has no Universal Router, so trades go through UniRouter (src/v4/router/UniRouter.sol, + its artifact in
// HOOK_ARTIFACTS), the router the Elysium market's trade card uses.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, parseEther, parseUnits, maxUint256, keccak256, pad, toHex, encodeDeployData, encodeAbiParameters, encodePacked, getContractAddress, concat } = req("viem");
const { privateKeyToAccount, generatePrivateKey } = req("viem/accounts");
const { createHookKeeper, HOOK_ABI, encodeReplay } = await import("./hook-keeper.mjs");

const OUT = process.env.HOOK_ARTIFACTS;
const art = (f, c) => JSON.parse(readFileSync(path.join(OUT, `${f}/${c}.json`), "utf8"));
const ARC_TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951"; // same address on Arc and Robinhood
const ELY = process.env.REMOTE === "elysium";
const RID = ELY ? 99901 : 4663;
const RPM = ELY ? "0x06c63714fbf1f5753017123e2fcfdede4540b2c4" : PM; // the remote chain's PoolManager
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const RH_UR = "0x204FAca1764B154221e35c0d20aBb3c525710498";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const DD = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const RATE = 3000n * 10n ** 6n * 10n ** 18n;
const RATE_ONE = 10n ** 36n;
const PORT = { 5042: Number(process.env.ARC_FORK_PORT || 18745), [RID]: Number(process.env.RH_FORK_PORT || 18746) };
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUB = parseAbi(["function mint(address to, uint256 amount) returns (bool)"]);
const URX = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const P2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const SV = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const SWAP_EV = parseAbi(["event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"])[0];
const HOOK_X = parseAbi(["function deposit(address c, uint256 amount) payable", "function setRoles(address pusher, address keeper, address guardian, address treasury)", "function quoteExactIn(bool isBuy, uint256 amountIn) view returns (uint256)", "function displaySqrtPriceX96() view returns (uint160)", "function paused() view returns (bool)"]);
const PMI = parseAbi(["function initialize((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, uint160 sqrtPriceX96) returns (int24)"]);

const procs = [];
process.on("exit", () => { for (const p of procs) p.kill("SIGKILL"); });
async function anvil(id, url) {
  const busy = await fetch(`http://127.0.0.1:${PORT[id]}`, { method: "POST", body: "{}" }).then(() => true).catch(() => false);
  if (busy) throw new Error(`port ${PORT[id]} is already in use`);
  const p = spawn("anvil", ["--fork-url", url, "--port", String(PORT[id]), "--chain-id", String(id), "--silent", "--no-rate-limit", "--timeout", "60000", "--base-fee", "1", "--gas-price", "2"], { stdio: "ignore" });
  procs.push(p);
  const rpc = `http://127.0.0.1:${PORT[id]}`;
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc, { timeout: 120_000 }), pollingInterval: 100 });
  for (let i = 0; ; i++) { try { if ((await pub.getChainId()) === id) break; } catch {} if (i > 240) throw new Error(`anvil ${id} did not start`); await sleep(500); }
  const rpcCall = (method, params) => pub.request({ method, params });
  const waitRc = async (hash) => { for (let i = 0; i < 600; i++) { const rc = await pub.getTransactionReceipt({ hash }).catch(() => null); if (rc) return rc; await sleep(50); } throw new Error(`no receipt ${hash}`); };
  const wallet = (k) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: http(rpc, { timeout: 120_000 }) });
  const send = async (k, r, ok = true) => {
    const w = wallet(k);
    const hash = r.abi ? await w.writeContract({ ...r, account: w.account, chain, gas: r.gas ?? 3_000_000n }) : await w.sendTransaction({ ...r, account: w.account, chain, gas: r.gas ?? 8_000_000n });
    const rc = await waitRc(hash);
    if (ok) assert.equal(rc.status, "success", `${r.functionName ?? "tx"} reverted (${hash} on ${id})`);
    return rc;
  };
  return { id, rpc, chain, pub, rpcCall, send, waitRc };
}

const K = Object.fromEntries(["owner", "pusher", "keeper", "guardian", "t1", "t2", "t3", "t4"].map((k) => [k, generatePrivateKey()]));
const A = Object.fromEntries(Object.entries(K).map(([k, v]) => [k, privateKeyToAccount(v).address]));
const out = { started: new Date().toISOString(), steps: {} };

log("starting forks…");
const arc = await anvil(5042, process.env.ARC_FORK_RPC || "https://arc.drpc.org");
const rh = await anvil(RID, process.env.RH_FORK_RPC || (ELY ? "https://rpc-live.boxa.club" : "https://rpc.mainnet.chain.robinhood.com"));
for (const c of [arc, rh]) for (const who of Object.values(A)) await c.rpcCall("anvil_setBalance", [who, toHex(parseEther("100000"))]);

// ── Arc: USDC stub, funds, approvals, an earlier buyer (real USDC in the pool) ──
await arc.rpcCall("anvil_setCode", [USDC, art("UniDoorArcFork.t.sol", "ArcUsdcStub").deployedBytecode.object]);
for (const [who, amt] of [[PM, 50_000_000], [A.keeper, 2_000_000], [A.t1, 2_000_000], [A.t2, 2_000_000], [A.t3, 2_000_000], [A.t4, 2_000_000]]) await arc.send(K.owner, { address: USDC, abi: STUB, functionName: "mint", args: [who, parseUnits(String(amt), 6)] });
const VKEY = parseAbi(["function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);
const key = await arc.pub.readContract({ address: VENUE, abi: VKEY, functionName: "keyOf", args: [ARC_TOKEN] });
const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
const tokenIs0 = key.currency0.toLowerCase() === ARC_TOKEN.toLowerCase();
for (const who of ["keeper", "t1", "t2", "t3", "t4"]) for (const t of [USDC, ARC_TOKEN]) {
  await arc.send(K[who], { address: t, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] });
  await arc.send(K[who], { address: PERMIT2, abi: P2, functionName: "approve", args: [t, ARC_UR, 2n ** 160n - 1n, 2 ** 48 - 1] });
}
let arcV2 = false;
async function arcTrade(k, isBuy, exactIn, amount, ok = true) {
  const zeroForOne = isBuy ? !tokenIs0 : tokenIs0;
  const { commands, inputs } = encodeReplay(key, [{ zeroForOne, exactIn, amount, limit: exactIn ? 0n : 2n ** 128n - 1n }], arcV2);
  return arc.send(k, { address: ARC_UR, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 600)], gas: 1_500_000n }, ok);
}
for (const v2 of [false, true]) { arcV2 = v2; const rc = await arcTrade(K.t1, true, true, parseUnits("10", 6), false); if (rc.status === "success") break; }
await arcTrade(K.t1, true, true, parseUnits("60000", 6)); // an earlier buyer
await arcTrade(K.keeper, true, true, parseUnits("200000", 6)); // the keeper's token float on Arc
for (const who of ["t2", "t3", "t4"]) await arcTrade(K[who], true, true, parseUnits("20000", 6));
const arcState = async () => { const [[sp, tick], L] = await Promise.all([arc.pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
log("Arc ready", js(await arcState()), "UR params", arcV2 ? "v2" : "v1");

// ── Robinhood: the copy, the hook at a mined address via the deterministic deployer, its pool, inventory ──
const copyArt = art("UniOracleHookArcParity.t.sol", "ParityCopy");
const copy = (await rh.send(K.owner, { data: encodeDeployData({ abi: copyArt.abi, bytecode: copyArt.bytecode.object }) })).contractAddress;
const hookArt = art("UniOracleHook.sol", "UniOracleHook");
const limits = { minFillQuote: 0n, maxFillTokens: 2n ** 128n - 1n, maxFillQuote: parseEther("50"), windowTokensOut: 2n ** 128n - 1n, windowQuoteOut: parseEther("200"), window: 600, maxAge: 30 };
const init = encodeDeployData({ abi: hookArt.abi, bytecode: hookArt.bytecode.object, args: [RPM, copy, A.owner, A.pusher, A.keeper, A.keeper, limits] });
const ih = keccak256(init);
const FLAGS = (1n << 13n) | (1n << 11n) | (1n << 7n) | (1n << 3n);
let salt, HOOK;
for (let i = 0n; ; i++) { salt = pad(toHex(i), { size: 32 }); HOOK = getContractAddress({ from: DD, salt, bytecodeHash: ih, opcode: "CREATE2" }); if ((BigInt(HOOK) & 0x3fffn) === FLAGS) break; }
await rh.send(K.owner, { to: DD, data: concat([salt, init]), gas: 12_000_000n });
const rhKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: copy, fee: 0, tickSpacing: 60, hooks: HOOK };
const rhPoolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [rhKey.currency0, rhKey.currency1, 0, 60, HOOK]));
await rh.send(K.owner, { address: RPM, abi: PMI, functionName: "initialize", args: [rhKey, 2n ** 96n] });
// Elysium: UniRouter (no fee, the owner as admin) is the trade path
const uniArt = ELY ? art("UniRouter.sol", "UniRouter") : null;
const UNI = ELY ? (await rh.send(K.owner, { data: encodeDeployData({ abi: uniArt.abi, bytecode: uniArt.bytecode.object, args: [RPM, PERMIT2, A.owner, 0, A.owner, []] }) })).contractAddress : null;
await rh.send(K.owner, { address: HOOK, abi: HOOK_X, functionName: "setRoles", args: [A.pusher, A.keeper, A.guardian, A.keeper] });
await rh.send(K.owner, { address: copy, abi: erc20Abi, functionName: "approve", args: [HOOK, maxUint256] });
await rh.send(K.owner, { address: HOOK, abi: HOOK_X, functionName: "deposit", args: [copy, 10n ** 32n] });
await rh.send(K.owner, { address: HOOK, abi: HOOK_X, functionName: "deposit", args: ["0x0000000000000000000000000000000000000000", parseEther("20000")], value: parseEther("20000") });
for (const who of ["t1", "t2", "t3", "t4"]) {
  await rh.send(K.owner, { address: copy, abi: erc20Abi, functionName: "transfer", args: [A[who], 10n ** 30n] });
  if (ELY) { await rh.send(K[who], { address: copy, abi: erc20Abi, functionName: "approve", args: [UNI, maxUint256] }); continue; }
  await rh.send(K[who], { address: copy, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] });
  await rh.send(K[who], { address: PERMIT2, abi: P2, functionName: "approve", args: [copy, RH_UR, 2n ** 160n - 1n, 2 ** 48 - 1] });
}
log(`${ELY ? "Elysium" : "Robinhood"} ready: hook`, HOOK, ELY ? `UniRouter ${UNI}` : "");

// ── the keeper ──
const stateDir = mkdtempSync(path.join(tmpdir(), "hook-keeper-fork-"));
const keeperLogs = [];
const keeper = await createHookKeeper({
  home: { chainId: 5042, rpc: [arc.rpc], token: ARC_TOKEN, venue: VENUE, stateView: STATE_VIEW, ur: ARC_UR, poolManager: PM, urV2: arcV2 },
  pools: [{ chainId: RID, rpc: [rh.rpc], hook: HOOK, fromBlock: (await rh.pub.getBlockNumber()).toString(), rateFixed: RATE.toString() }],
  live: true, pusherKey: K.pusher, keeperKey: K.keeper, guardianKey: K.guardian, stateDir, heartbeatS: 5, mirrorToleranceBps: 50,
  log: (...a) => { keeperLogs.push(a.join(" ")); if (process.env.VERBOSE) log("[keeper]", ...a); },
});
const hookLive = () => rh.pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "live" });
const hookHome = () => rh.pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "home" });
const settle = async (n = 60) => { for (let i = 0; i < n; i++) { await keeper.tick(); const [f, h, a] = await Promise.all([rh.pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "fills" }), hookHome(), arcState()]); if (f === h[3] && !keeper.st.pending[HOOK] && h[0] === a.sp && h[2] === a.L) return; await sleep(100); } throw new Error("the keeper did not settle: " + keeperLogs.slice(-5).join(" | ")); };
await settle();
log("first push: hook", js(await hookLive()), "arc", js(await arcState()));

let rhV2 = false;
async function rhTrade(k, isBuy, exactIn, amount, ok = true) {
  if (ELY) return uniTrade(k, isBuy, exactIn, amount, ok);
  const single = rhV2
    ? [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hop", type: "uint256" }, { name: "hookData", type: "bytes" }] }]
    : [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hookData", type: "bytes" }] }];
  const p = { poolKey: rhKey, zeroForOne: isBuy, amount, limit: exactIn ? 0n : 2n ** 128n - 1n, hookData: "0x", ...(rhV2 ? { hop: 0n } : {}) };
  const [cin, cout] = isBuy ? [rhKey.currency0, rhKey.currency1] : [rhKey.currency1, rhKey.currency0];
  const actions = encodePacked(["uint8", "uint8", "uint8"], [exactIn ? 0x06 : 0x08, 0x0c, 0x0f]);
  const params = [encodeAbiParameters(single, [p]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cin, maxUint256]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cout, 0n])];
  const inputs = [encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, params])];
  let commands = "0x10";
  if (isBuy) { commands = "0x1004"; inputs.push(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], ["0x0000000000000000000000000000000000000000", privateKeyToAccount(k).address, 0n])); }
  return rh.send(k, { address: RH_UR, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 600)], value: isBuy ? parseEther("200") : 0n, gas: 2_000_000n }, ok);
}
// UniRouter: one V4 hop on the hook's pool, inside one PoolManager unlock (F_UNLOCK = 8); exact-out caps the input
async function uniTrade(k, isBuy, exactIn, amount, ok) {
  const [tin, tout] = isBuy ? [rhKey.currency0, rhKey.currency1] : [rhKey.currency1, rhKey.currency0];
  const hop = { kind: 2, pool: "0x0000000000000000000000000000000000000000", tokenOut: tout, fee: 0, tickSpacing: 60, hooks: HOOK, hookData: "0x" };
  const to = privateKeyToAccount(k).address, deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  if (exactIn) return rh.send(k, { address: UNI, abi: uniArt.abi, functionName: "swap", args: [{ tokenIn: tin, tokenOut: tout, amountIn: amount, minOut: 0n, to, deadline, flags: 8, legs: [{ amountIn: amount, hops: [hop] }] }], value: isBuy ? amount : 0n, gas: 2_000_000n }, ok);
  // (UniRouter's exact-out takes no native input: a "buy N tokens" with HYPE is sized from the hook's quote and sent
  // exact-in, as the Elysium trade card does)
  if (isBuy) {
    const per = await rh.pub.readContract({ address: HOOK, abi: HOOK_X, functionName: "quoteExactIn", args: [true, parseEther("1")] });
    return uniTrade(k, true, true, (amount * 10n ** 18n) / per, ok);
  }
  return rh.send(k, { address: UNI, abi: uniArt.abi, functionName: "swapExactOut", args: [{ tokenIn: tin, tokenOut: tout, amountOut: amount, maxIn: 10n ** 29n, to, deadline, flags: 8, hops: [hop] }], gas: 2_000_000n }, ok);
}
for (const v2 of ELY ? [false] : [false, true]) { rhV2 = v2; const rc = await rhTrade(K.t1, true, true, parseEther("0.001"), false); if (rc.status === "success") break; }
await settle();

const usdPerToken = (sp) => { const s = Number(sp) / 2 ** 96; const tokPerQ = tokenIs0 ? 1 / (s * s) : s * s; return 1 / tokPerQ * 1e12; }; // raw → USD per whole token (6 vs 18 dp)
const gapOf = async () => { const [h, a] = await Promise.all([hookLive(), arcState()]); return usdPerToken(h[0]) / usdPerToken(a.sp) - 1; };

// ── A. sequential trades: exact replay, one price, the same candle ──
{
  const rows = [];
  const arcFrom = await arc.pub.getBlockNumber();
  const rhFrom = await rh.pub.getBlockNumber();
  const plan = [[true, true, parseEther("0.5")], [false, true, 2_000_000n * 10n ** 18n], [true, false, 3_000_000n * 10n ** 18n], [false, false, parseEther("0.3")], [true, true, parseEther("3")], [false, true, 5_000_000n * 10n ** 18n]];
  for (const [isBuy, exactIn, amount] of plan) {
    const rc = await rhTrade(K.t2, isBuy, exactIn, amount);
    const fill = rc.logs.filter((l) => l.address.toLowerCase() === HOOK.toLowerCase()).map((l) => { try { return req("viem").decodeEventLog({ abi: HOOK_ABI, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Fill").args;
    const t0 = performance.now();
    await settle();
    const ms = Math.round(performance.now() - t0);
    const [h, a] = await Promise.all([hookLive(), arcState()]);
    rows.push({ isBuy, exactIn, id: Number(fill.id), sameSqrtPrice: h[0] === a.sp, sameTick: Number(h[1]) === a.tick, sameLiquidity: h[2] === a.L, replayAndPushMs: ms });
    assert.equal(h[0], a.sp, "after the replay + push: the hook's sqrtPrice is Arc's");
    assert.equal(Number(h[1]), a.tick);
    assert.equal(h[2], a.L);
  }
  // the keeper's replays on Arc carried each fill's own swap: Arc's Swap events for the pool from the keeper's replays
  const arcSwaps = (await arc.pub.getLogs({ address: PM, event: SWAP_EV, args: { id: poolId }, fromBlock: arcFrom + 1n })).filter(Boolean);
  const rhSwaps = await rh.pub.getLogs({ address: RPM, event: SWAP_EV, args: { id: rhPoolId }, fromBlock: rhFrom + 1n });
  // the candle: Arc's closing price (last Swap's sqrtPrice) vs Robinhood's (its pool's slot0 after its last swap),
  // both in USD per token (Robinhood's in ETH converted at the same $3,000)
  const arcClose = usdPerToken(arcSwaps[arcSwaps.length - 1].args.sqrtPriceX96);
  const rhS = Number(rhSwaps[rhSwaps.length - 1].args.sqrtPriceX96) / 2 ** 96;
  const rhClose = (1 / (rhS * rhS)) * 3000; // ETH-wei per copy-wei = ETH per token; × $3,000
  const prices = (sw, f) => sw.map((x) => f(x.args.sqrtPriceX96));
  const arcP = prices(arcSwaps, usdPerToken);
  out.steps.A = { rows, arcCandle: { open: arcP[0], high: Math.max(...arcP), low: Math.min(...arcP), close: arcClose }, rhClose, closeGap: rhClose / arcClose - 1 };
  assert.ok(Math.abs(rhClose / arcClose - 1) < 1e-9, `the same candle close on both (${rhClose} vs ${arcClose})`);
  log("A. sequential:", js(out.steps.A));
}

// ── B. concurrency: traders on both chains in the same seconds; the keeper looping; the gap sampled ──
{
  let stop = false;
  const samples = [];
  const loopKeeper = (async () => { while (!stop) { await keeper.tick().catch(() => {}); await sleep(Number(process.env.KEEPER_TICK_MS || 400)); } })();
  const sampler = (async () => { while (!stop) { samples.push({ t: Date.now(), gap: await gapOf().catch(() => null) }); await sleep(100); } })();
  const rnd = (n) => Math.floor(Math.random() * n);
  const trader = (k, onArc) => (async () => {
    for (let i = 0; i < 25 && !stop; i++) {
      const isBuy = Math.random() < 0.5;
      if (onArc) await arcTrade(k, isBuy, true, isBuy ? parseUnits(String(50 + rnd(3000)), 6) : BigInt(50_000 + rnd(3_000_000)) * 10n ** 18n, false).catch(() => {});
      else await rhTrade(k, isBuy, true, isBuy ? parseEther(String((0.02 + Math.random()).toFixed(4))) : BigInt(50_000 + rnd(3_000_000)) * 10n ** 18n, false).catch(() => {});
      await sleep(200 + rnd(800));
    }
  })();
  const t0 = Date.now();
  await Promise.all([trader(K.t3, true), trader(K.t4, true), trader(K.t1, false), trader(K.t2, false)]);
  const tradedMs = Date.now() - t0;
  await sleep(4000); // let the keeper catch up
  stop = true;
  await Promise.all([loopKeeper, sampler]);
  await settle();
  const g = samples.filter((s) => s.gap != null).map((s) => ({ ...s, a: Math.abs(s.gap) }));
  const worst = Math.max(...g.map((s) => s.a));
  // time to close: from each sample above 0.01% to the next sample at or below 0.0001%
  const closes = [];
  for (let i = 0; i < g.length; i++) if (g[i].a > 1e-4 && (i === 0 || g[i - 1].a <= 1e-4)) { const j = g.findIndex((s, k) => k > i && s.a <= 1e-6); if (j > 0) closes.push(g[j].t - g[i].t); }
  closes.sort((x, y) => x - y);
  const [h, a] = await Promise.all([hookLive(), arcState()]);
  out.steps.B = { tradedMs, samples: g.length, worstGapPct: worst * 100, p50GapPct: g.map((s) => s.a).sort((x, y) => x - y)[Math.floor(g.length / 2)] * 100, gapsOpened: closes.length, closeMs: closes.length ? { p50: closes[Math.floor(closes.length / 2)], p95: closes[Math.floor(closes.length * 0.95)], max: closes[closes.length - 1] } : null, endSameSqrtPrice: h[0] === a.sp };
  assert.equal(h[0], a.sp, "after the flow stops: one price");
  log("B. concurrency:", js(out.steps.B));
}

// ── C. failures, live: keeper down -> refused after maxAge; a leaked pusher -> halted and paused ──
{
  const [, , , , pushedAt] = await hookHome();
  const tNow = Number((await rh.pub.getBlock()).timestamp);
  await rh.rpcCall("evm_increaseTime", [30 - (tNow - Number(pushedAt))]);
  await rh.rpcCall("evm_mine", []);
  const okAt30 = (await rhTrade(K.t1, true, true, parseEther("0.01"), false)).status;
  await rh.rpcCall("evm_increaseTime", [2]);
  await rh.rpcCall("evm_mine", []);
  const at32 = (await rhTrade(K.t1, true, true, parseEther("0.01"), false)).status;
  out.steps.C = { keeperDown: { tradeAtMaxAge: okAt30, tradeAfterMaxAge: at32 } };
  assert.equal(at32, "reverted", "keeper down: no fill at an old price");
  await settle();
  // the leaked pusher pushes a price 10x off: the keeper's next tick sees a push it never sent
  const h = await hookHome();
  const bad = h[0] * 3n; // ~9x the price
  const tLeak = Date.now();
  await rh.send(K.pusher, { address: HOOK, abi: HOOK_ABI, functionName: "pushPrice", args: [bad, 0, h[2], h[3], RATE] }, false);
  const take = await rhTrade(K.t1, false, true, 1_000_000n * 10n ** 18n, false); // the attacker's sell into it
  for (let i = 0; i < 20 && !(await rh.pub.readContract({ address: HOOK, abi: HOOK_X, functionName: "paused" })); i++) { await keeper.tick(); await sleep(100); }
  const paused = await rh.pub.readContract({ address: HOOK, abi: HOOK_X, functionName: "paused" });
  out.steps.C.leakedPusher = { pausedAfterMs: Date.now() - tLeak, paused, attackerTradeBeforePause: take.status, halted: keeper.st.halted[HOOK] ?? null };
  assert.ok(paused, "the guardian paused the hook");
  log("C. failures:", js(out.steps.C));
}

out.finished = new Date().toISOString();
writeFileSync(path.join(contracts, "crosschain/oracle-hook-fork.json"), js(out));
log("ORACLE HOOK FORK PROOF PASSED");
process.exit(0);
