// SUPERSEDED (2026-10-30): this drove UniOracleHook v2 (x*y=k on pushed reserves) on OP Sepolia. v3 (Arc's pool
// replicated) is rehearsed by script/oracle-hook-testnet-v3.mjs; this script no longer matches the hook's ABI.
// TESTNET REHEARSAL of the Uniswap v4 hook market (src/crosschain/UniOracleHook.sol + script/oracle-keeper.mjs, hook
// mode): home = Arbitrum Sepolia (the test token's v2 pool), remote = OP Sepolia. OP Sepolia has no canonical v4, so a
// v4-core PoolManager and v4-core's PoolSwapTest router are deployed there (the canonical PoolManager + Universal
// Router path is proven on BSC and Robinhood forks: test/crosschain/UniOracleHookFork.t.sol). The hook goes to an
// address mined for its flags through the deterministic deployer, exactly as on mainnet. The keeper pushes the home
// price, swaps go through the router, every fill is mirrored onto Arbitrum.
// Keys: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (owner + user), ~/.config/unipad/keeper-testnet.key (keeper,
// treasury), ~/.config/unipad/oracle-signer-testnet.key (pusher). State: crosschain/oracle-hook-testnet.json
//   HOOK_ARTIFACTS=<forge out dir with PoolManager / PoolSwapTest / UniOracleHook> node --experimental-strip-types script/oracle-hook-testnet.mjs
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, defineChain, fallback, http, parseAbi, erc20Abi, parseEther, maxUint256, encodeDeployData, encodeAbiParameters, getContractAddress, keccak256, concat, pad, toHex, parseEventLogs } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");
const { createOracleKeeper, ORACLE_HOOK_ABI } = await import("./oracle-keeper.mjs");

const hub = JSON.parse(readFileSync(path.join(contracts, "crosschain/hub-testnet.json"), "utf8"));
const kt = JSON.parse(readFileSync(path.join(contracts, "crosschain/keeper-testnet.json"), "utf8"));
const stateFile = path.join(contracts, "crosschain/oracle-hook-testnet.json");
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const save = () => writeFileSync(stateFile, js(st));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const OUT = process.env.HOOK_ARTIFACTS;
const art = (f, c) => JSON.parse(readFileSync(path.join(OUT, `${f}/${c}.json`), "utf8"));

const HOME = 421614, OP = 11155420;
const RPC = { [HOME]: ["https://arbitrum-sepolia-rpc.publicnode.com", "https://sepolia-rollup.arbitrum.io/rpc"], [OP]: ["https://optimism-sepolia-rpc.publicnode.com", "https://optimism-sepolia.drpc.org", "https://sepolia.optimism.io"] };
const DD = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const D = privateKeyToAccount(readFileSync(path.resolve(contracts, "../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const K_KEY = readFileSync(path.join(homedir(), ".config/unipad/keeper-testnet.key"), "utf8").trim();
const S_KEY = readFileSync(path.join(homedir(), ".config/unipad/oracle-signer-testnet.key"), "utf8").trim();
const KP = privateKeyToAccount(K_KEY), SG = privateKeyToAccount(S_KEY);
const N = Object.fromEntries([HOME, OP].map((id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RPC[id] } } });
  const transport = fallback(RPC[id].map((u) => http(u, { retryCount: 5, retryDelay: 1200 })));
  return [id, { chain, pub: createPublicClient({ chain, transport, pollingInterval: 250 }), w: (a) => createWalletClient({ chain, account: a, transport }) }];
}));
async function send(id, acct, r) {
  const w = N[id].w(acct);
  const hash = r.abi
    ? await w.writeContract({ ...r, account: acct, chain: N[id].chain, gas: await N[id].pub.estimateContractGas({ ...r, account: acct }).then((g) => (g * 13n) / 10n + 30_000n) })
    : await w.sendTransaction({ ...r, account: acct, chain: N[id].chain });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(rc.status, "success", `${r.functionName ?? "tx"} reverted ${hash}`);
  return rc;
}
const COPY = hub.routers[OP], TOKEN = hub.token;
const FLAGS = (1n << 13n) | (1n << 11n) | (1n << 7n) | (1n << 3n);

// ── 1. v4 PoolManager + test router on OP Sepolia ──
if (!st.pm) {
  const pmArt = art("PoolManager.sol", "PoolManager");
  const rc = await send(OP, D, { data: encodeDeployData({ abi: pmArt.abi, bytecode: pmArt.bytecode.object, args: [D.address] }) });
  st.pm = rc.contractAddress; save();
  log("PoolManager", st.pm);
}
if (!st.router) {
  const r = art("PoolSwapTest.sol", "PoolSwapTest");
  const rc = await send(OP, D, { data: encodeDeployData({ abi: r.abi, bytecode: r.bytecode.object, args: [st.pm] }) });
  st.router = rc.contractAddress; save();
  log("PoolSwapTest", st.router);
}

// ── 2. the hook at a mined address (deterministic deployer, CREATE2), exactly as on mainnet ──
// v2 of the hook (2026-10-30: the Arc pools' fee-off-output curve + home's real depth in each push): a new address
if (st.hook && st.hookVersion !== 2) {
  st.v1 = { hook: st.hook, hookSalt: st.hookSalt, run: st.run, acceptedByHand: st.acceptedByHand };
  for (const k of ["hook", "hookSalt", "poolInit", "run", "acceptedByHand"]) delete st[k];
  save();
}
const hookArt = art("UniOracleHook.sol", "UniOracleHook");
const limits = { maxFillTokens: parseEther("1500"), maxFillQuote: parseEther("0.0006"), windowTokensOut: parseEther("6000"), windowQuoteOut: parseEther("0.0025"), window: 60, maxAge: 60, maxImpactBps: 1500, minFeeBps: 50 };
if (!st.hook) {
  const init = encodeDeployData({ abi: hookArt.abi, bytecode: hookArt.bytecode.object, args: [st.pm, COPY, "0x0000000000000000000000000000000000000000", D.address, SG.address, KP.address, KP.address, limits] });
  const ih = keccak256(init);
  let salt, addr;
  for (let i = 0n; ; i++) {
    salt = pad(toHex(i), { size: 32 });
    addr = getContractAddress({ from: DD, salt, bytecodeHash: ih, opcode: "CREATE2" });
    if ((BigInt(addr) & 0x3fffn) === FLAGS) break;
  }
  await send(OP, D, { to: DD, data: concat([salt, init]) });
  st.hook = addr; st.hookSalt = salt; st.hookVersion = 2; save();
  log("UniOracleHook", addr, "salt", salt);
}
const HOOK = st.hook;
const key = { currency0: "0x0000000000000000000000000000000000000000", currency1: COPY, fee: 0, tickSpacing: 60, hooks: HOOK };
const PM_ABI = parseAbi(["function initialize((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, uint160 sqrtPriceX96) returns (int24)"]);
if (!st.poolInit) {
  await send(OP, D, { address: st.pm, abi: PM_ABI, functionName: "initialize", args: [key, 79228162514264337593543950336n] });
  st.poolInit = true; save();
}

// ── 3. the keeper treasury's inventory in the hook; the pusher's gas ──
const HOOK_ABI = parseAbi([
  "function deposit(address c, uint256 amount) payable",
  "function inventory() view returns (uint256, uint256)",
  "function reserves() view returns (uint256, uint256)",
  "function quoteExactIn(bool isBuy, uint256 amountIn) view returns (uint256)",
]);
const [it, iq] = await N[OP].pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "inventory" });
if (it === 0n) {
  const bal = await N[OP].pub.readContract({ address: COPY, abi: erc20Abi, functionName: "balanceOf", args: [KP.address] });
  const amt = bal > parseEther("4000") ? parseEther("4000") : bal;
  await send(OP, KP, { address: COPY, abi: erc20Abi, functionName: "approve", args: [HOOK, maxUint256] });
  await send(OP, KP, { address: HOOK, abi: HOOK_ABI, functionName: "deposit", args: [COPY, amt] });
}
if (iq === 0n) await send(OP, KP, { address: HOOK, abi: HOOK_ABI, functionName: "deposit", args: ["0x0000000000000000000000000000000000000000", parseEther("0.0025")], value: parseEther("0.0025") });
if ((await N[OP].pub.getBalance({ address: SG.address })) < parseEther("0.0005")) await send(OP, D, { to: SG.address, value: parseEther("0.001"), data: "0x" });
log("inventory", js(await N[OP].pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "inventory" })));

// ── 4. the keeper, hook mode ──
const stateDir = mkdtempSync(path.join(tmpdir(), "oracle-hook-testnet-"));
// fills left by an earlier, interrupted run of this script were never mirrored: the keeper would rightly halt on them.
// For the rehearsal they are accepted by hand (recorded here), exactly what an operator does after checking home.
{
  const done = Number(await N[OP].pub.readContract({ address: HOOK, abi: ORACLE_HOOK_ABI, functionName: "fills" }));
  writeFileSync(path.join(stateDir, "oracle-state.json"), JSON.stringify({ mirrored: { [HOOK]: done }, judged: { [HOOK]: done } }));
  if (done) { st.acceptedByHand = [...(st.acceptedByHand ?? []), { fillsUpTo: done, at: new Date().toISOString() }]; save(); }
}
const v2Home = { name: "Uniswap v2", router: kt.v2[HOME].router, factory: kt.v2[HOME].factory, wnative: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73", feeBps: 30 };
const keeper = await createOracleKeeper({
  home: { chainId: HOME, token: TOKEN, rpc: RPC[HOME], v2: v2Home }, pools: [{ kind: "hook", chainId: OP, pool: HOOK, token: COPY, rpc: RPC[OP], fromBlock: (await N[OP].pub.getBlockNumber()).toString() }],
  spreadBps: 20, live: true, signerKey: S_KEY, keeperKey: K_KEY, stateDir, log, heartbeatS: 20,
});
// pushes are not awaited by the keeper: measure only once the hook's price really changed
const pushedAt = async () => (await N[OP].pub.readContract({ address: HOOK, abi: ORACLE_HOOK_ABI, functionName: "price" }))[3];
const waitPush = async (prev) => { for (let i = 0; i < 40; i++) { if ((await pushedAt()) > prev) return true; await new Promise((r) => setTimeout(r, 500)); } return false; };
const at0 = await pushedAt();
await keeper.tick(); // first push
await waitPush(at0);
const homePx = async () => {
  const pair = kt.pools[HOME];
  const [r0, r1] = await N[HOME].pub.readContract({ address: pair, abi: parseAbi(["function getReserves() view returns (uint112,uint112,uint32)"]), functionName: "getReserves" });
  const t0 = await N[HOME].pub.readContract({ address: pair, abi: parseAbi(["function token0() view returns (address)"]), functionName: "token0" });
  return t0.toLowerCase() === TOKEN.toLowerCase() ? Number(r1) / Number(r0) : Number(r0) / Number(r1);
};
const hookPx = async () => { const [T, Q] = await N[OP].pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "reserves" }); return Number(Q) / Number(T); };
log("first push: gap", ((await hookPx()) / (await homePx()) - 1).toFixed(6));

// ── 5. swaps through the v4 router, each mirrored onto Arbitrum ──
const ROUTER_ABI = parseAbi(["function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, (bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params, (bool takeClaims,bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)"]);
await send(OP, D, { address: COPY, abi: erc20Abi, functionName: "approve", args: [st.router, maxUint256] });
const rows = [];
for (const [i, side] of ["buy", "sell", "buy", "sell", "buy", "sell"].entries()) {
  const buy = side === "buy";
  const amount = buy ? parseEther("0.0002") : parseEther("300");
  const exp = await N[OP].pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "quoteExactIn", args: [buy, amount] });
  const t0 = performance.now();
  const w = N[OP].w(D);
  const sendSwap = () => w.writeContract({
    address: st.router, abi: ROUTER_ABI, functionName: "swap", account: D, chain: N[OP].chain, gas: 600_000n, value: buy ? amount : 0n,
    args: [key, { zeroForOne: buy, amountSpecified: -amount, sqrtPriceLimitX96: buy ? 4295128740n : 1461446703485210103287273052203988822378723970341n }, { takeClaims: false, settleUsingBurn: false }, "0x"],
  });
  const hash = await sendSwap().catch(async () => { await new Promise((r) => setTimeout(r, 3000)); return sendSwap(); }); // public RPC throttling
  const rc = await N[OP].pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  const fillMs = performance.now() - t0;
  if (rc.status !== "success") { rows.push({ i, side, reverted: hash }); log(`swap ${i} reverted ${hash}`); continue; }
  const gapBefore = (await hookPx()) / (await homePx()) - 1;
  const tm = performance.now();
  const atBefore = await pushedAt();
  await keeper.tick(); // mirror onto home (and push)
  if (!(await waitPush(atBefore))) { await keeper.tick(); await waitPush(atBefore); }
  const mirrorMs = performance.now() - tm;
  const gapAfter = (await hookPx()) / (await homePx()) - 1;
  rows.push({ i, side, hash, expected: exp, fillMs: Math.round(fillMs), mirrorAndPushMs: Math.round(mirrorMs), gapBefore, gapAfter });
  log(`swap ${i} ${side} via the v4 router: confirmed in ${Math.round(fillMs)} ms; gap ${(gapBefore * 100).toFixed(2)}% -> ${(gapAfter * 100).toFixed(3)}% after mirror + push (${Math.round(mirrorMs)} ms)`);
}
const ok = rows.filter((r) => !r.reverted);
st.run = {
  at: new Date().toISOString(), rows, keeper: keeper.status(),
  maxGapAfter: Math.max(...ok.map((r) => Math.abs(r.gapAfter))), maxGapBefore: Math.max(...ok.map((r) => Math.abs(r.gapBefore))),
  inventory: await N[OP].pub.readContract({ address: HOOK, abi: HOOK_ABI, functionName: "inventory" }),
};
save();
assert.ok(ok.length >= 4, "most swaps filled");
assert.ok(st.run.maxGapAfter < 0.001, `the chains agree after mirror + push (${st.run.maxGapAfter})`);
log("ORACLE HOOK TESTNET REHEARSAL PASSED", js({ maxGapBefore: st.run.maxGapBefore, maxGapAfter: st.run.maxGapAfter, lag: st.run.keeper.lagMs }));
process.exit(0);
