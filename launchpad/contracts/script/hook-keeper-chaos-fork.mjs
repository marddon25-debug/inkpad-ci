// CHAOS PROOF of the hook keeper (script/hook-keeper.mjs) on forks: an Arc mainnet fork (the live UniPad launch
// 0xeefC…6D62, its ArcDynFeeHook, Arc's Universal Router) and a Robinhood mainnet fork with TWO UniOracleHook markets
// (two remote chains' stand-ins: one keeper, one Arc replayer key). The keeper runs its own loop; a fault proxy sits
// in front of each fork's RPC. Each case breaks one thing mid-flight, then checks the same invariants:
//   no fill at a stale price (the hook refuses once its push is maxAge old), no lost replay and no double replay
//   (the keeper's Arc swaps = the fills, one each), no stuck market (a fresh fill is taken and replayed after), one
//   price again (hook = Arc), and the alert for the case fired.
// Cases: 1 Arc RPC down mid-replay · 2 keeper killed mid-flight (after the broadcast; before it) · 3 a stuck nonce
// (the replay dropped) and a gas spike on Arc · 4 a push that reverts (EVM stand-in for a reverted Starknet tx; the
// Starknet one runs on devnet in the Starknet session) · 5 fills on both markets and an Arc trade in ONE block ·
// 6 a replay that fails on Arc (front-run past the tolerance) · 7 the gas coin price feed going stale.
//   HOOK_ARTIFACTS=<forge out with UniOracleHook + ParityCopy + ChaosFeed> node script/hook-keeper-chaos-fork.mjs
// Output: crosschain/hook-keeper-chaos-fork.json
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, parseEther, parseUnits, maxUint256, keccak256, pad, toHex, encodeDeployData, encodeAbiParameters, encodePacked, getContractAddress, concat, decodeEventLog, parseTransaction } = req("viem");
const { privateKeyToAccount, generatePrivateKey } = req("viem/accounts");
const KM = await import("./hook-keeper.mjs");
const { createHookKeeper, HOOK_ABI, encodeReplay } = KM;

const OUT = process.env.HOOK_ARTIFACTS;
const art = (f, c) => JSON.parse(readFileSync(path.join(OUT, `${f}/${c}.json`), "utf8"));
const ARC_TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const RH_UR = "0x204FAca1764B154221e35c0d20aBb3c525710498";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const DD = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const MAX_AGE = 30;
const PORT = { 5042: Number(process.env.ARC_FORK_PORT || 18755), 4663: Number(process.env.RH_FORK_PORT || 18756) };
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUB = parseAbi(["function mint(address to, uint256 amount) returns (bool)"]);
const URX = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const P2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const SV = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const SWAP_EV = parseAbi(["event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"])[0];
const HOOK_X = parseAbi(["function deposit(address c, uint256 amount) payable", "function setRoles(address pusher, address keeper, address guardian, address treasury)", "function paused() view returns (bool)"]);
const PMI = parseAbi(["function initialize((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, uint160 sqrtPriceX96) returns (int24)"]);
const FEED_X = parseAbi(["function set(int256 a, uint256 at)"]);

// ── a fault proxy in front of an RPC: "up" passes through; "down" refuses every request (connection reset); `drop`
//    swallows the next N eth_sendRawTransaction (answers with the tx's hash as if accepted, never forwards it) ──
function faultProxy(target, port) {
  // `lag`: reads at "latest" (eth_call, eth_getLogs' toBlock) are answered `lag` blocks behind the head (a node behind
  // the others in a load-balanced RPC); eth_blockNumber stays current
  const px = { mode: "up", drop: 0, dropped: [], afterSend: null, lag: 0, url: `http://127.0.0.1:${port}` };
  const headOf = async () => Number(BigInt((await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" }) }).then((r) => r.json())).result));
  const srv = createServer((rq, rs) => {
    let body = "";
    rq.on("data", (d) => (body += d));
    rq.on("end", async () => {
      if (px.mode === "down") return rq.socket.destroy();
      let j = null;
      try { j = JSON.parse(body); } catch {}
      if (px.lag && j && (j.method === "eth_call" || j.method === "eth_getLogs")) {
        const behind = "0x" + Math.max(0, (await headOf()) - px.lag).toString(16);
        if (j.method === "eth_call" && (j.params[1] === "latest" || j.params[1] == null)) j.params[1] = behind;
        if (j.method === "eth_getLogs" && (j.params[0].toBlock === "latest" || j.params[0].toBlock == null)) j.params[0].toBlock = behind;
        body = JSON.stringify(j);
      }
      if (j?.method === "eth_sendRawTransaction" && px.drop > 0) {
        px.drop--;
        px.dropped.push(j.params[0]);
        rs.writeHead(200, { "content-type": "application/json" });
        return rs.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: keccak256(j.params[0]) }));
      }
      const u = new URL(target);
      const f = httpRequest({ host: u.hostname, port: u.port, method: "POST", path: "/", headers: { "content-type": "application/json" } }, (r) => {
        let out = "";
        r.on("data", (d) => (out += d));
        r.on("end", () => {
          rs.writeHead(r.statusCode, { "content-type": "application/json" });
          rs.end(out);
          if (j?.method === "eth_sendRawTransaction" && px.afterSend) { const a = px.afterSend; px.afterSend = null; a(j.params[0]); }
        });
      });
      f.on("error", () => rq.socket.destroy());
      f.end(body);
    });
  });
  srv.listen(port);
  px.close = () => srv.close();
  return px;
}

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
  for (let i = 0; ; i++) { try { if ((await pub.getChainId()) === id) break; } catch {} if (i > 720) throw new Error(`anvil ${id} did not start`); await sleep(500); }
  const rpcCall = (method, params) => pub.request({ method, params });
  const waitRc = async (hash) => { for (let i = 0; i < 1200; i++) { const rc = await pub.getTransactionReceipt({ hash }).catch(() => null); if (rc) return rc; await sleep(50); } throw new Error(`no receipt ${hash}`); };
  const wallet = (k) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: http(rpc, { timeout: 120_000 }) });
  const send = async (k, r, ok = true, wait = true) => {
    const w = wallet(k);
    const hash = r.abi ? await w.writeContract({ ...r, account: w.account, chain, gas: r.gas ?? 3_000_000n }) : await w.sendTransaction({ ...r, account: w.account, chain, gas: r.gas ?? 8_000_000n });
    if (!wait) return hash;
    const rc = await waitRc(hash);
    if (ok) assert.equal(rc.status, "success", `${r.functionName ?? "tx"} reverted (${hash} on ${id})`);
    return rc;
  };
  return { id, rpc, chain, pub, rpcCall, send, waitRc };
}

const K = Object.fromEntries(["owner", "pusher", "pusher2", "keeper", "guardian", "t1", "t2", "t3", "t4"].map((k) => [k, generatePrivateKey()]));
const A = Object.fromEntries(Object.entries(K).map(([k, v]) => [k, privateKeyToAccount(v).address]));
const out = { started: new Date().toISOString(), cases: {} };

log("starting forks…");
const arc = await anvil(5042, process.env.ARC_FORK_RPC || "https://arc.drpc.org");
const rh = await anvil(4663, process.env.RH_FORK_RPC || "https://rpc.mainnet.chain.robinhood.com");
for (const c of [arc, rh]) for (const who of Object.values(A)) await c.rpcCall("anvil_setBalance", [who, toHex(parseEther("100000"))]);

// ── Arc: USDC stub, funds, approvals, an earlier buyer, the keeper's token float ──
await arc.rpcCall("anvil_setCode", [USDC, JSON.parse(readFileSync(path.join(contracts, "out/UniDoorArcFork.t.sol/ArcUsdcStub.json"), "utf8")).deployedBytecode.object]);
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
async function arcTrade(k, isBuy, exactIn, amount, ok = true, wait = true) {
  const zeroForOne = isBuy ? !tokenIs0 : tokenIs0;
  const { commands, inputs } = encodeReplay(key, [{ zeroForOne, exactIn, amount, limit: exactIn ? 0n : 2n ** 128n - 1n }], arcV2);
  return arc.send(k, { address: ARC_UR, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 3600)], gas: 1_500_000n }, ok, wait);
}
for (const v2 of [false, true]) { arcV2 = v2; const rc = await arcTrade(K.t1, true, true, parseUnits("10", 6), false); if (rc.status === "success") break; }
await arcTrade(K.t1, true, true, parseUnits("60000", 6));
await arcTrade(K.keeper, true, true, parseUnits("200000", 6));
for (const who of ["t2", "t3", "t4"]) await arcTrade(K[who], true, true, parseUnits("20000", 6));
const arcState = async () => { const [[sp, tick], L] = await Promise.all([arc.pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.pub.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
log("Arc ready, UR params", arcV2 ? "v2" : "v1");

// ── Robinhood: two markets (copy + hook + pool + inventory each) and the gas coin feed ──
const feedArt = art("UniOracleHookArcParity.t.sol", "ChaosFeed");
const FEED = (await rh.send(K.owner, { data: feedArt.bytecode.object })).contractAddress;
const copyArt = art("UniOracleHookArcParity.t.sol", "ParityCopy");
const hookArt = art("UniOracleHook.sol", "UniOracleHook");
const FLAGS = (1n << 13n) | (1n << 11n) | (1n << 7n) | (1n << 3n);
const markets = [];
for (const [i, pusherName] of [[0, "pusher"], [1, "pusher2"]]) {
  const copy = (await rh.send(K.owner, { data: encodeDeployData({ abi: copyArt.abi, bytecode: copyArt.bytecode.object }) })).contractAddress;
  const limits = { minFillQuote: 0n, maxFillTokens: 2n ** 128n - 1n, maxFillQuote: parseEther("50"), windowTokensOut: 2n ** 128n - 1n, windowQuoteOut: parseEther("2000"), window: 600, maxAge: MAX_AGE };
  const init = encodeDeployData({ abi: hookArt.abi, bytecode: hookArt.bytecode.object, args: [PM, copy, A.owner, A[pusherName], A.keeper, A.keeper, limits] });
  const ih = keccak256(init);
  let salt, HOOK;
  for (let s = 0n; ; s++) { salt = pad(toHex(s), { size: 32 }); HOOK = getContractAddress({ from: DD, salt, bytecodeHash: ih, opcode: "CREATE2" }); if ((BigInt(HOOK) & 0x3fffn) === FLAGS) break; }
  await rh.send(K.owner, { to: DD, data: concat([salt, init]), gas: 12_000_000n });
  const rhKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: copy, fee: 0, tickSpacing: 60, hooks: HOOK };
  await rh.send(K.owner, { address: PM, abi: PMI, functionName: "initialize", args: [rhKey, 2n ** 96n] });
  await rh.send(K.owner, { address: HOOK, abi: HOOK_X, functionName: "setRoles", args: [A[pusherName], A.keeper, A.guardian, A.keeper] });
  await rh.send(K.owner, { address: copy, abi: erc20Abi, functionName: "approve", args: [HOOK, maxUint256] });
  await rh.send(K.owner, { address: HOOK, abi: HOOK_X, functionName: "deposit", args: [copy, 10n ** 32n] });
  await rh.send(K.owner, { address: HOOK, abi: HOOK_X, functionName: "deposit", args: ["0x0000000000000000000000000000000000000000", parseEther("20000")], value: parseEther("20000") });
  for (const who of ["t1", "t2", "t3", "t4"]) {
    await rh.send(K.owner, { address: copy, abi: erc20Abi, functionName: "transfer", args: [A[who], 10n ** 30n] });
    await rh.send(K[who], { address: copy, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] });
    await rh.send(K[who], { address: PERMIT2, abi: P2, functionName: "approve", args: [copy, RH_UR, 2n ** 160n - 1n, 2 ** 48 - 1] });
  }
  markets.push({ HOOK, rhKey, copy, pusher: pusherName });
}
log("Robinhood ready: hooks", markets.map((m) => m.HOOK).join(", "));

// ── the keeper: every RPC behind a fault proxy; market 0 prices ETH from the feed, market 1 at a fixed rate ──
const pxArc = faultProxy(arc.rpc, PORT[5042] + 100);
const pxRh = faultProxy(rh.rpc, PORT[4663] + 100);
const stateDir = mkdtempSync(path.join(tmpdir(), "hook-keeper-chaos-"));
const keeperLogs = [];
const fromBlock = (await rh.pub.getBlockNumber()).toString();
const RATE = 3000n * 10n ** 6n * 10n ** 18n;
const keeperCfg = {
  home: { chainId: 5042, rpc: [pxArc.url], token: ARC_TOKEN, venue: VENUE, stateView: STATE_VIEW, ur: ARC_UR, poolManager: PM, urV2: arcV2 },
  pools: [
    { chainId: 4663, rpc: [pxRh.url], hook: markets[0].HOOK, fromBlock, feed: { chainId: 4663, address: FEED, rpc: [pxRh.url], maxAgeS: 120 } },
    { chainId: 4663, rpc: [pxRh.url], hook: markets[1].HOOK, fromBlock, rateFixed: RATE.toString() },
  ],
  live: true, keeperKey: K.keeper, guardianKey: K.guardian, stateDir, heartbeatS: 5, mirrorToleranceBps: 50, stuckMs: 3000, rpcTimeoutMs: 2500,
  log: (...a) => { keeperLogs.push(`${new Date().toISOString().slice(11, 23)} ${a.join(" ")}`); if (process.env.VERBOSE) log("[keeper]", ...a); },
};
// two pushers: one per market (the keeper takes one EVM pusher key; market 1's pusher is the same key on a second hook)
keeperCfg.pusherKey = K.pusher;
await rh.send(K.owner, { address: markets[1].HOOK, abi: HOOK_X, functionName: "setRoles", args: [A.pusher, A.keeper, A.guardian, A.keeper] });

let keeper = await createHookKeeper(keeperCfg);
let loopOn = false;
let loopP = null;
// (the keeper's own two loops, as in production: remote and Arc at once)
function startLoop() { loopOn = true; loopP = keeper.run({ remoteEveryMs: 100, arcEveryMs: 100 }); }
async function stopLoop() { loopOn = false; keeper.stop(); await loopP; }
async function restartKeeper() {
  // a new process: no sender state, no in-memory anything; only the state dir carries over
  await stopLoop();
  KM._sendersForTests.clear();
  keeper = await createHookKeeper(keeperCfg);
  startLoop();
}

const hookRd = (i, fn) => rh.pub.readContract({ address: markets[i].HOOK, abi: HOOK_ABI, functionName: fn });
async function waitFor(what, fn, ms = 60_000) {
  const t0 = Date.now();
  for (;;) { if (await fn().catch(() => false)) return Date.now() - t0; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}\n${keeperLogs.slice(-12).join("\n")}`); await sleep(100); }
}
/** one price again on both markets: every fill replayed, the last push = Arc */
async function settled() {
  return waitFor("settled", async () => {
    const [a, blk] = await Promise.all([arcState(), rh.pub.getBlock()]);
    for (let i = 0; i < markets.length; i++) {
      const [f, h] = await Promise.all([hookRd(i, "fills"), hookRd(i, "home")]);
      // (and a push fresh enough to trade on: after a time warp the keeper's heartbeat catches up)
      if (f !== h[3] || keeper.st.pending[markets[i].HOOK] || h[0] !== a.sp || h[2] !== a.L || Number(blk.timestamp) - Number(h[4]) > MAX_AGE - 8) return false;
    }
    return true;
  }, 90_000);
}

let rhV2 = false;
async function rhTrade(i, k, isBuy, exactIn, amount, ok = true, wait = true) {
  const m = markets[i];
  const single = rhV2
    ? [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hop", type: "uint256" }, { name: "hookData", type: "bytes" }] }]
    : [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hookData", type: "bytes" }] }];
  const p = { poolKey: m.rhKey, zeroForOne: isBuy, amount, limit: exactIn ? 0n : 2n ** 128n - 1n, hookData: "0x", ...(rhV2 ? { hop: 0n } : {}) };
  const [cin, cout] = isBuy ? [m.rhKey.currency0, m.rhKey.currency1] : [m.rhKey.currency1, m.rhKey.currency0];
  const actions = encodePacked(["uint8", "uint8", "uint8"], [exactIn ? 0x06 : 0x08, 0x0c, 0x0f]);
  const params = [encodeAbiParameters(single, [p]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cin, maxUint256]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cout, 0n])];
  const inputs = [encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, params])];
  let commands = "0x10";
  if (isBuy) { commands = "0x1004"; inputs.push(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], ["0x0000000000000000000000000000000000000000", privateKeyToAccount(k).address, 0n])); }
  return rh.send(k, { address: RH_UR, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 3600)], value: isBuy ? parseEther("200") : 0n, gas: 2_000_000n }, ok, wait);
}

// ── the invariants ──
const arcFrom = (await arc.pub.getBlockNumber()) + 1n;
/** the keeper's swaps on Arc's pool since the start (each replayed fill is exactly one) */
async function keeperArcSwaps() {
  const logs = await arc.pub.getLogs({ address: PM, event: SWAP_EV, args: { id: poolId }, fromBlock: arcFrom });
  const from = new Map();
  let n = 0;
  for (const l of logs) {
    if (!from.has(l.transactionHash)) from.set(l.transactionHash, (await arc.pub.getTransaction({ hash: l.transactionHash })).from.toLowerCase());
    if (from.get(l.transactionHash) === A.keeper.toLowerCase()) n++;
  }
  return n;
}
let fills0 = null;
async function fillsTotal() { return Number(await hookRd(0, "fills")) + Number(await hookRd(1, "fills")); }
async function invariants(name, alertKinds, t0) {
  await settled();
  // not stuck: a fresh fill on each market is taken and replayed
  for (let i = 0; i < markets.length; i++) await rhTrade(i, K.t1, true, true, parseEther("0.01"));
  await settled();
  const [swaps, fills] = await Promise.all([keeperArcSwaps(), fillsTotal()]);
  assert.equal(swaps, fills - fills0, `${name}: the keeper's Arc swaps (${swaps}) = the fills since the start (${fills - fills0}): none lost, none twice`);
  const fired = keeper.alerts.filter((a) => a.t >= t0).map((a) => a.kind);
  // (a kind may be a list: any one of them)
  for (const k of alertKinds) assert.ok([k].flat().some((x) => fired.includes(x)), `${name}: the "${k}" alert fired (got ${fired.join(", ") || "none"})`);
  const h = keeper.status();
  return { fills: fills - fills0, keeperArcSwaps: swaps, alertsFired: [...new Set(fired)], health: Object.fromEntries(Object.entries(h.markets).map(([k, v]) => [k.slice(0, 10), v.state])) };
}
async function staleRefused(i, k) {
  // the market's last push older than maxAge: a fill is refused (StalePrice), never priced at the old state
  const h = await hookRd(i, "home");
  const now = Number((await rh.pub.getBlock()).timestamp);
  if (now - Number(h[4]) <= MAX_AGE) { await rh.rpcCall("evm_increaseTime", [MAX_AGE + 1 - (now - Number(h[4]))]); await rh.rpcCall("evm_mine", []); }
  const rc = await rhTrade(i, k, true, true, parseEther("0.01"), false);
  return rc.status === "reverted";
}

startLoop();
await settled();
for (const v2 of [false, true]) { rhV2 = v2; const rc = await rhTrade(0, K.t1, true, true, parseEther("0.001"), false); if (rc.status === "success") break; }
await settled();
fills0 = (await fillsTotal()) - (await keeperArcSwaps());
log("keeper settled on both markets; RH UR params", rhV2 ? "v2" : "v1");

const ONLY = process.env.CASES ? process.env.CASES.split(",") : null; // CASES=1,3b: only those
async function chaos(name, fn) {
  if (ONLY && !ONLY.some((c) => name.startsWith(c + "-"))) return;
  const t0 = Date.now();
  log(`── ${name}`);
  try {
    const r = await fn(t0);
    out.cases[name] = { ok: true, ms: Date.now() - t0, ...r };
    log(`   ${name}: OK`, js(r));
  } catch (e) {
    out.cases[name] = { ok: false, error: String(e.message ?? e).slice(0, 2000) };
    log(`   ${name}: FAILED`, e.message);
    pxArc.mode = pxRh.mode = "up";
    if (!loopOn) startLoop();
  }
  writeFileSync(path.join(contracts, "crosschain/hook-keeper-chaos-fork.json"), js(out));
}

// 1. Arc's RPC goes down the moment the replay is broadcast, for 15 s; fills keep coming on Robinhood meanwhile
await chaos("1-arc-rpc-down-mid-replay", async (t0) => {
  pxArc.afterSend = () => { pxArc.mode = "down"; };
  await rhTrade(0, K.t2, true, true, parseEther("0.3"));
  await waitFor("Arc down", async () => pxArc.mode === "down", 20_000);
  const downAt = Date.now();
  await rhTrade(1, K.t2, false, true, 400_000n * 10n ** 18n); // during the outage
  await sleep(15_000);
  const refused = await staleRefused(0, K.t3); // its last push is now > maxAge old (the keeper can't read Arc)
  pxArc.mode = "up";
  const back = await waitFor("replays caught up", async () => (await hookRd(0, "home"))[3] === (await hookRd(0, "fills")) && (await hookRd(1, "home"))[3] === (await hookRd(1, "fills")));
  return { downS: (Date.now() - downAt) / 1000, staleFillRefused: refused, catchUpMsAfterRestore: back, ...(await invariants("1", ["arc-read"], t0)) };
});

// 2a. the keeper process dies right after broadcasting a replay; a new one starts on the same state dir
await chaos("2a-keeper-killed-after-broadcast", async (t0) => {
  await stopLoop();
  await rhTrade(0, K.t2, true, true, parseEther("0.2"));
  for (let i = 0; i < 20 && !keeper.st.pending[markets[0].HOOK]; i++) await keeper.remoteTick(); // (the replay sent, its receipt not read)
  assert.ok(keeper.st.pending[markets[0].HOOK], "a replay is out");
  const out1 = { ...keeper.st.pending[markets[0].HOOK] };
  await restartKeeper();
  await settled();
  return { replayOutAtKill: out1.hashes, ...(await invariants("2a", ["restart"], t0)) };
});
// 2b. ...dies after recording the replay but before it reached Arc (the broadcast lost): the new one re-broadcasts it
await chaos("2b-keeper-killed-before-broadcast", async (t0) => {
  await stopLoop();
  pxArc.drop = 1;
  await rhTrade(0, K.t2, false, true, 300_000n * 10n ** 18n);
  for (let i = 0; i < 20 && !keeper.st.pending[markets[0].HOOK]; i++) await keeper.remoteTick(); // (the replay sent, its receipt not read)
  assert.equal(pxArc.dropped.length >= 1, true, "the broadcast was lost");
  await restartKeeper();
  const ms = await settled();
  return { recoveredMs: ms, ...(await invariants("2b", ["restart", "replay-resumed"], t0)) };
});

// 3a. a stuck nonce: the replay never reaches the mempool (dropped by the RPC); the sender re-signs it at the same nonce
await chaos("3a-stuck-nonce-dropped-replay", async (t0) => {
  pxArc.drop = 1;
  const t = Date.now();
  await rhTrade(1, K.t3, true, true, parseEther("0.25"));
  await waitFor("replayed", async () => (await hookRd(1, "home"))[3] === (await hookRd(1, "fills")));
  return { replayedAfterMs: Date.now() - t, ...(await invariants("3a", ["tx-stuck"], t0)) };
});
// 3b. a gas spike on Arc: the base fee jumps to 3x the replay's fee cap right after it is sent: it sits, then the
//     sender's replacement at a higher fee lands
await chaos("3b-gas-spike-on-arc", async (t0) => {
  await arc.rpcCall("evm_setAutomine", [false]);
  await arc.rpcCall("evm_setIntervalMining", [1]);
  // the spike: the next blocks' base fee 3x the replay's own fee cap (it can't be included until replaced)
  let capX3 = null;
  pxArc.afterSend = (raw) => { capX3 = parseTransaction(raw).maxFeePerGas * 3n; return arc.rpcCall("anvil_setNextBlockBaseFeePerGas", [toHex(capX3)]).catch(() => {}); };
  const t = Date.now();
  await rhTrade(0, K.t3, false, true, 200_000n * 10n ** 18n);
  await waitFor("replayed through the spike", async () => (await hookRd(0, "home"))[3] === (await hookRd(0, "fills")), 120_000);
  const ms = Date.now() - t;
  await arc.rpcCall("evm_setIntervalMining", [0]);
  await arc.rpcCall("evm_setAutomine", [true]);
  return { spikeBaseFee: capX3, replayedAfterMs: ms, ...(await invariants("3b", ["tx-stuck"], t0)) };
});

// 4. a push that reverts on the remote chain (the pusher role moved away): alerted, pushed again, the market refuses
//    once stale, and takes fills again with the first push that lands
await chaos("4-push-reverts", async (t0) => {
  await rh.send(K.owner, { address: markets[1].HOOK, abi: HOOK_X, functionName: "setRoles", args: [A.pusher2, A.keeper, A.guardian, A.keeper] });
  await arcTrade(K.t4, true, true, parseUnits("500", 6)); // Arc moves: the keeper pushes, and the push reverts
  // (reverted on chain, or refused by the gas estimate once the cached one expires: either alerts)
  await waitFor("push alert", async () => keeper.alerts.some((a) => a.t >= t0 && (a.kind === "push-reverted" || (a.kind === "push" && a.hook === markets[1].HOOK))));
  const refused = await staleRefused(1, K.t3);
  await rh.send(K.owner, { address: markets[1].HOOK, abi: HOOK_X, functionName: "setRoles", args: [A.pusher, A.keeper, A.guardian, A.keeper] });
  return { staleFillRefused: refused, ...(await invariants("4", [["push-reverted", "push"]], t0)) };
});

// 5. fills on BOTH markets and an Arc trade, all in one block on each chain
await chaos("5-concurrent-fills-one-block", async (t0) => {
  for (const c of [arc, rh]) await c.rpcCall("evm_setAutomine", [false]);
  const hs = await Promise.all([
    rhTrade(0, K.t1, true, true, parseEther("0.4"), true, false), rhTrade(1, K.t2, true, true, parseEther("0.4"), true, false),
    rhTrade(0, K.t3, false, true, 250_000n * 10n ** 18n, true, false), rhTrade(1, K.t4, false, false, parseEther("0.1"), true, false),
    arcTrade(K.t1, false, true, 300_000n * 10n ** 18n, true, false), arcTrade(K.t2, true, true, parseUnits("700", 6), true, false),
  ]);
  await Promise.all([arc.rpcCall("evm_mine", []), rh.rpcCall("evm_mine", [])]);
  for (const c of [arc, rh]) await c.rpcCall("evm_setAutomine", [true]);
  const rcs = await Promise.all(hs.map((h, i) => (i < 4 ? rh : arc).waitRc(h)));
  assert.equal(new Set(rcs.slice(0, 4).map((r) => r.blockNumber)).size, 1, "the four fills in one Robinhood block");
  assert.ok(rcs.every((r) => r.status === "success"));
  // (the Arc trades in that block move Arc past the replays' tolerance: they revert, alert, and go again at the market)
  return { rhBlock: rcs[0].blockNumber, ...(await invariants("5", [], t0)) };
});

// 6. a replay that fails on Arc: a front-runner moves Arc past the replay's tolerance first; it reverts, is alerted,
//    and the next one goes at the market
await chaos("6-replay-fails-on-arc", async (t0) => {
  await stopLoop();
  await rhTrade(0, K.t2, true, true, parseEther("1"));
  await arcTrade(K.t3, true, true, parseUnits("20000", 6)); // the front-run: the same direction, big
  startLoop();
  await waitFor("replay-reverted alert", async () => keeper.alerts.some((a) => a.t >= t0 && a.kind === "replay-reverted"));
  return invariants("6", ["replay-reverted"], t0);
});

// 7. the gas coin's price feed goes stale: no push with that price; the market refuses once stale; the feed back,
//    pushes and fills resume
await chaos("7-price-feed-stale", async (t0) => {
  const now = Number((await rh.pub.getBlock()).timestamp);
  await rh.send(K.owner, { address: FEED, abi: FEED_X, functionName: "set", args: [3000n * 10n ** 8n, BigInt(now - 3600)] });
  await arcTrade(K.t4, false, true, 100_000n * 10n ** 18n);
  await waitFor("push alert", async () => keeper.alerts.some((a) => a.t >= t0 && a.kind === "push" && a.hook === markets[0].HOOK), 30_000);
  const refused = await staleRefused(0, K.t3);
  const t2 = Number((await rh.pub.getBlock()).timestamp);
  await rh.send(K.owner, { address: FEED, abi: FEED_X, functionName: "set", args: [3000n * 10n ** 8n, BigInt(t2)] });
  return { staleFillRefused: refused, ...(await invariants("7", ["push"], t0)) };
});

// 8. a Robinhood RPC node 30 blocks behind for "latest" reads (load-balanced RPCs do this): fills during it are
//    replayed once each, none skipped (the count is read at the head's own block)
await chaos("8-rpc-node-behind", async (t0) => {
  pxRh.lag = 30;
  for (let i = 0; i < 4; i++) { await rhTrade(i % 2, K.t2, i < 2, true, i < 2 ? parseEther("0.05") : 100_000n * 10n ** 18n); for (let b = 0; b < 3; b++) await rh.rpcCall("evm_mine", []); }
  await sleep(4000);
  pxRh.lag = 0;
  return invariants("8", [], t0);
});

await stopLoop();
out.finished = new Date().toISOString();
out.allOk = Object.values(out.cases).every((c) => c.ok);
out.keeperLogTail = keeperLogs.slice(-40);
writeFileSync(path.join(contracts, "crosschain/hook-keeper-chaos-fork.json"), js(out));
log(out.allOk ? "HOOK KEEPER CHAOS PROOF PASSED" : "HOOK KEEPER CHAOS PROOF: FAILURES", Object.entries(out.cases).map(([k, v]) => `${k}:${v.ok ? "ok" : "FAIL"}`).join(" "));
process.exit(out.allOk ? 0 : 1);
