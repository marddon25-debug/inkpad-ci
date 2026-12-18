// TESTNET REHEARSAL of the price-alignment keeper on the live testnet hub (contracts/crosschain/hub-testnet.json): the
// test token's route Arbitrum Sepolia (home) + OP Sepolia + Base Sepolia, a v2 pair against ETH on every chain, the
// keeper's own key, Hyperlane's REAL testnet relayer for inventory moves. Arbitrum and OP Sepolia have no Uniswap v2,
// so the canonical Uniswap v2 bytecode (npm @uniswap/v2-core 1.0.1 + v2-periphery 1.1.0-beta.0; pair init hash
// 0x96e8ac42…845f, the one Router02 hard-codes) is deployed there once; Base Sepolia's own Uniswap v2 is used.
// Steps (each resumes from contracts/crosschain/keeper-testnet.json):
//   v2 on Arb + OP -> home pool on Arb -> seed tokens moved to OP + Base -> their pools at the home price -> keeper funded
//   -> dry tick (inside the band) -> a buy on OP opens a gap -> live tick closes it -> a token rebalance through the route,
//   delivered by Hyperlane's relayer.
// Keys: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY = the creator/user (throwaway, testnet only); the keeper's own
// key is ~/.config/unipad/keeper-testnet.key (made on first run, 0600).
//   node --experimental-strip-types scripts/multichain-keeper-testnet.mjs
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, defineChain, fallback, http, parseAbi, erc20Abi, parseEther, formatEther, formatUnits, maxUint256, pad, parseEventLogs, encodeDeployData } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

const { createKeeper } = await import("./multichain-keeper.mjs");
const root = new URL("../../", import.meta.url);
const hubSt = JSON.parse(readFileSync(new URL("contracts/crosschain/hub-testnet.json", root), "utf8"));
const stateFile = new URL("contracts/crosschain/keeper-testnet.json", root);
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v));

const D_KEY = readFileSync(new URL(".env.testnet.local", root), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const keyFile = path.join(homedir(), ".config/unipad/keeper-testnet.key");
if (!existsSync(keyFile)) { mkdirSync(path.dirname(keyFile), { recursive: true }); writeFileSync(keyFile, `${generatePrivateKey()}\n`, { mode: 0o600 }); }
const K_KEY = readFileSync(keyFile, "utf8").trim();
const D = privateKeyToAccount(D_KEY), Kp = privateKeyToAccount(K_KEY);

const HOME = 421614, OP = 11155420, BASE = 84532;
const RPC = {
  [HOME]: ["https://arbitrum-sepolia-rpc.publicnode.com", "https://sepolia-rollup.arbitrum.io/rpc"],
  [OP]: ["https://optimism-sepolia-rpc.publicnode.com", "https://sepolia.optimism.io"],
  [BASE]: ["https://base-sepolia-rpc.publicnode.com", "https://sepolia.base.org"],
};
const WETH = { [HOME]: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73", [OP]: "0x4200000000000000000000000000000000000006", [BASE]: "0x4200000000000000000000000000000000000006" };
const TOKEN = hubSt.token;
const ROUTERS = hubSt.routers; // home = collateral; copies = their own ERC-20
const asset = (id) => (id === HOME ? TOKEN : ROUTERS[id]);
const N = Object.fromEntries([HOME, OP, BASE].map((id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RPC[id] } } });
  const transport = fallback(RPC[id].map((u) => http(u, { retryCount: 3, retryDelay: 1500 })));
  const pub = createPublicClient({ chain, transport });
  const w = (acct) => createWalletClient({ chain, account: acct, transport });
  return [id, { chain, pub, w }];
}));
async function send(id, acct, req) {
  const w = N[id].w(acct);
  const hash = req.data && !req.abi ? await w.sendTransaction({ ...req, account: acct, chain: N[id].chain }) : await w.writeContract({ ...req, account: acct, chain: N[id].chain });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(rc.status, "success", `${req.functionName ?? "tx"} on ${id} reverted (${hash})`);
  return rc;
}
const bal = (id, who) => N[id].pub.readContract({ address: asset(id), abi: erc20Abi, functionName: "balanceOf", args: [who] });
const dl = () => BigInt(Math.floor(Date.now() / 1000) + 3600);
const V2 = parseAbi([
  "function addLiquidityETH(address token,uint256 amountTokenDesired,uint256 amountTokenMin,uint256 amountETHMin,address to,uint256 deadline) payable returns (uint256,uint256,uint256)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
  "function factory() view returns (address)",
]);
const FACTORY = parseAbi(["function getPair(address,address) view returns (address)"]);
const WARP = parseAbi(["function transferRemote(uint32,bytes32,uint256) payable returns (bytes32)", "function quoteGasPayment(uint32) view returns (uint256)"]);
const MAILBOX = parseAbi(["function delivered(bytes32) view returns (bool)", "event DispatchId(bytes32 indexed messageId)"]);
const MBX = { [HOME]: "0x598facE78a4302f11E3de0bee1894Da0b2Cb71F8", [OP]: "0x6966b0E55883d49BFB24539356a2f8A673E02039", [BASE]: "0x6966b0E55883d49BFB24539356a2f8A673E02039" };

async function waitDelivered(to, id) {
  const t = Date.now();
  for (;;) {
    if (await N[to].pub.readContract({ address: MBX[to], abi: MAILBOX, functionName: "delivered", args: [id] }).catch(() => false)) return (Date.now() - t) / 1000;
    if (Date.now() - t > 600_000) throw new Error(`message ${id} not delivered on ${to} in 10 min`);
    await new Promise((r) => setTimeout(r, 4000));
  }
}
async function move(acct, from, to, amount, recipient) {
  if (from === HOME) {
    const a = await N[from].pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "allowance", args: [acct.address, ROUTERS[HOME]] });
    if (a < amount) await send(from, acct, { address: TOKEN, abi: erc20Abi, functionName: "approve", args: [ROUTERS[HOME], maxUint256] });
  }
  const fee = await N[from].pub.readContract({ address: ROUTERS[from], abi: WARP, functionName: "quoteGasPayment", args: [to] });
  const rc = await send(from, acct, { address: ROUTERS[from], abi: WARP, functionName: "transferRemote", args: [to, pad(recipient, { size: 32 }), amount], value: fee });
  const id = parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0].args.messageId;
  const secs = await waitDelivered(to, id);
  log(`moved ${formatEther(amount)} ${from}->${to} in ${secs.toFixed(0)} s (${rc.transactionHash})`);
  return { tx: rc.transactionHash, messageId: id, secs };
}

// ── 1. canonical Uniswap v2 on Arbitrum + OP Sepolia ──
function v2Artifacts() {
  const dir = process.env.UNISWAP_V2_ARTIFACTS || mkdtempSync(path.join(tmpdir(), "univ2-"));
  const core = path.join(dir, "uniswap-v2-core-1.0.1/package/build/UniswapV2Factory.json");
  if (!existsSync(core)) {
    execFileSync("npm", ["pack", "@uniswap/v2-core@1.0.1", "@uniswap/v2-periphery@1.1.0-beta.0", "--silent"], { cwd: dir });
    for (const f of ["uniswap-v2-core-1.0.1", "uniswap-v2-periphery-1.1.0-beta.0"]) { mkdirSync(path.join(dir, f), { recursive: true }); execFileSync("tar", ["xzf", `${f}.tgz`, "-C", f], { cwd: dir }); }
  }
  const j = (p) => JSON.parse(readFileSync(path.join(dir, p), "utf8"));
  return { factory: j("uniswap-v2-core-1.0.1/package/build/UniswapV2Factory.json"), router: j("uniswap-v2-periphery-1.1.0-beta.0/package/build/UniswapV2Router02.json") };
}
st.v2 ??= { [BASE]: { router: "0x1689E7B1F10000AE47eBfE339a4f69dECd19F602", factory: "0x7Ae58f10f7849cA6F5fB71b7f45CB416c9204b1e" } };
for (const id of [HOME, OP]) {
  if (st.v2[id]) continue;
  const art = v2Artifacts();
  const f = await send(id, D, { data: encodeDeployData({ abi: art.factory.abi, bytecode: `0x${art.factory.bytecode.replace(/^0x/, "")}`, args: [D.address] }) });
  const r = await send(id, D, { data: encodeDeployData({ abi: art.router.abi, bytecode: `0x${art.router.bytecode.replace(/^0x/, "")}`, args: [f.contractAddress, WETH[id]] }) });
  st.v2[id] = { factory: f.contractAddress, router: r.contractAddress, factoryTx: f.transactionHash, routerTx: r.transactionHash };
  save();
  log(`Uniswap v2 on ${id}: factory ${f.contractAddress} router ${r.contractAddress}`);
}
const dexOf = (id) => ({ name: "Uniswap v2", router: st.v2[id].router, factory: st.v2[id].factory, wnative: WETH[id], feeBps: 30 });

// ── 2. pools at one price: home (Arb), then seed tokens moved to OP + Base and pooled at the home price ──
const POOL = { [HOME]: { tokens: parseEther("10000"), eth: parseEther("0.004") }, [OP]: { tokens: parseEther("10000"), eth: parseEther("0.004") }, [BASE]: { tokens: parseEther("1000"), eth: parseEther("0.0004") } };
st.pools ??= {};
for (const id of [HOME, OP, BASE]) {
  const pair = await N[id].pub.readContract({ address: st.v2[id].factory, abi: FACTORY, functionName: "getPair", args: [asset(id), WETH[id]] });
  if (pair && !/^0x0{40}$/.test(pair)) { st.pools[id] = pair; continue; }
  if (id !== HOME && (await bal(id, D.address)) < POOL[id].tokens) st[`seedMove_${id}`] = await move(D, HOME, id, POOL[id].tokens - (await bal(id, D.address)), D.address);
  const a = await N[id].pub.readContract({ address: asset(id), abi: erc20Abi, functionName: "allowance", args: [D.address, st.v2[id].router] });
  if (a < POOL[id].tokens) await send(id, D, { address: asset(id), abi: erc20Abi, functionName: "approve", args: [st.v2[id].router, maxUint256] });
  const rc = await send(id, D, { address: st.v2[id].router, abi: V2, functionName: "addLiquidityETH", args: [asset(id), POOL[id].tokens, 0n, 0n, D.address, dl()], value: POOL[id].eth });
  st.pools[id] = await N[id].pub.readContract({ address: st.v2[id].factory, abi: FACTORY, functionName: "getPair", args: [asset(id), WETH[id]] });
  st[`poolTx_${id}`] = rc.transactionHash;
  save();
  log(`pool on ${id}: ${st.pools[id]}`);
}

// ── 3. the keeper's inventory: ETH for gas + quote, tokens on every chain ──
const INV = { [HOME]: { eth: parseEther("0.006"), tokens: parseEther("5000") }, [OP]: { eth: parseEther("0.006"), tokens: parseEther("5000") }, [BASE]: { eth: parseEther("0.0003"), tokens: parseEther("500") } };
for (const id of [HOME, OP, BASE]) {
  const eth = await N[id].pub.getBalance({ address: Kp.address });
  if (eth < INV[id].eth / 2n) await send(id, D, { to: Kp.address, value: INV[id].eth - eth, data: "0x" });
  const have = await bal(id, Kp.address);
  if (have < INV[id].tokens / 2n) {
    if (id === HOME) await send(id, D, { address: TOKEN, abi: erc20Abi, functionName: "transfer", args: [Kp.address, INV[id].tokens - have] });
    else st[`keeperMove_${id}`] = await move(D, HOME, id, INV[id].tokens - have, Kp.address);
  }
}
st.keeper = Kp.address;
save();

// ── 4. the keeper: dry tick, a buy on OP, live tick, rebalance through the route ──
const stateDir = mkdtempSync(path.join(tmpdir(), "keeper-testnet-"));
const chains = Object.fromEntries([HOME, OP, BASE].map((id) => [id, { rpc: RPC[id], v2: dexOf(id) }]));
const caps = { maxTradeUsd: 50, minProfitUsd: 0.001, minDepthUsd: 0.5, maxGap: 0.8 };
const mk = (live) => createKeeper({ net: "testnet", hub: hubSt.hub, chains, tokens: [{ home: HOME, token: TOKEN }], key: K_KEY, live, stateDir, caps });
const dry = await mk(false);
const tok = (s) => { const v = Object.entries(s.tokens).find(([k]) => k.toLowerCase() === TOKEN.toLowerCase())?.[1]; assert.ok(v?.rows, `keeper saw no pools: ${JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x))}`); return v; };
const row = (s, id) => tok(s).rows.find((r) => r.chain === id);
const d0 = await dry.tick();
st.run = { at: new Date().toISOString(), before: { op: row(d0, OP), base: row(d0, BASE) } };
log("before:", js(st.run.before));

const buy = await send(OP, D, { address: st.v2[OP].router, abi: V2, functionName: "swapExactETHForTokens", args: [0n, [WETH[OP], asset(OP)], D.address, dl()], value: parseEther("0.0006") });
st.run.userBuy = { chain: OP, eth: "0.0006", tx: buy.transactionHash };
const keeper = await mk(true);
const l1 = await keeper.tick();
st.run.arb = row(l1, OP);
const l2 = await keeper.tick();
st.run.after = { op: row(l2, OP), base: row(l2, BASE) };
log("arb:", js(st.run.arb));
log("after:", js(st.run.after));
save();
assert.equal(st.run.arb.note, "traded");
// both pools are Uniswap v2 (0.3% each): the no-arbitrage band is ~0.60%; a sliver past it can't pay gas on $12 pools
assert.ok(Math.abs(st.run.after.op.gap) < 0.0065, `OP left at ${st.run.after.op.gap}`);

// rebalance: ask for 3x the tokens on OP; the keeper moves them from the chain with the surplus; Hyperlane delivers
const tk = [...keeper.tokens.values()][0];
const inv = tok(l2).inventory;
tk.targets = { [HOME]: { tokens: 1, quoteUsd: 0 }, [OP]: { tokens: inv[OP].tokens * 3, quoteUsd: 0 }, [BASE]: { tokens: 1, quoteUsd: 0 } };
await keeper.tick();
const ledger = () => readFileSync(path.join(stateDir, "keeper-ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const mv = ledger().filter((r) => r.kind === "move").at(-1);
assert.ok(mv, "the keeper sent a route move");
const t0 = Date.now();
while (!ledger().some((r) => r.kind === "moveDone")) {
  if (Date.now() - t0 > 600_000) throw new Error("move not delivered in 10 min");
  await new Promise((r) => setTimeout(r, 8000));
  await keeper.tick();
}
st.run.rebalance = { ...mv, deliveredSecs: (ledger().find((r) => r.kind === "moveDone").done - mv.t) / 1000 };
st.run.status = keeper.status();
st.run.ledger = ledger().filter((r) => ["arb", "move", "moveDone"].includes(r.kind));
save();
log(`TESTNET REHEARSAL PASSED: arb ${st.run.arb.plan.buyOn}->${st.run.arb.plan.sellOn} P&L $${st.run.arb.pnlUsd.toFixed(4)} (ETH at a flat $3000), gap ${(st.run.arb.gap * 100).toFixed(2)}% -> ${(st.run.after.op.gap * 100).toFixed(2)}%, rebalance delivered in ${st.run.rebalance.deliveredSecs.toFixed(0)} s`);
