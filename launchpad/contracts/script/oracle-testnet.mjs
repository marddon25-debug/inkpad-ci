// TESTNET REHEARSAL of the oracle-anchored market on the live testnet hub (crosschain/hub-testnet.json): home =
// Arbitrum Sepolia (the test token's v2 pool there, crosschain/keeper-testnet.json), remote = OP Sepolia, where a
// UniOraclePool over the token's copy fills at the home price and the oracle keeper (script/oracle-keeper.mjs) mirrors
// every fill onto Arbitrum. Real blocks, real RPCs: measures quote-to-fill latency, fill-to-mirror lag, the gap between
// the chains before and after each mirror, and settlement. Base Sepolia is left out: its throwaway key is nearly empty.
// Keys: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (owner, LP, user), ~/.config/unipad/keeper-testnet.key
// (keeper), ~/.config/unipad/oracle-signer-testnet.key (quote signer; made on first run). State: crosschain/oracle-testnet.json
//   ORACLE_POOL_ARTIFACT=<UniOraclePool.json> node --experimental-strip-types script/oracle-testnet.mjs
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, defineChain, fallback, http, parseAbi, erc20Abi, parseEther, formatEther, maxUint256, pad, parseEventLogs } = req("viem");
const { privateKeyToAccount, generatePrivateKey } = req("viem/accounts");
const { createOracleKeeper, ORACLE_POOL_ABI } = await import("./oracle-keeper.mjs");

const hub = JSON.parse(readFileSync(path.join(contracts, "crosschain/hub-testnet.json"), "utf8"));
const kt = JSON.parse(readFileSync(path.join(contracts, "crosschain/keeper-testnet.json"), "utf8"));
const stateFile = path.join(contracts, "crosschain/oracle-testnet.json");
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const save = () => writeFileSync(stateFile, js(st));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const HOME = 421614, OP = 11155420;
const RPC = { [HOME]: ["https://arbitrum-sepolia-rpc.publicnode.com", "https://sepolia-rollup.arbitrum.io/rpc"], [OP]: ["https://optimism-sepolia-rpc.publicnode.com", "https://sepolia.optimism.io"] };
const WETH = { [HOME]: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73", [OP]: "0x4200000000000000000000000000000000000006" };
const D_KEY = readFileSync(path.resolve(contracts, "../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const K_KEY = readFileSync(path.join(homedir(), ".config/unipad/keeper-testnet.key"), "utf8").trim();
const sFile = path.join(homedir(), ".config/unipad/oracle-signer-testnet.key");
if (!existsSync(sFile)) { mkdirSync(path.dirname(sFile), { recursive: true }); writeFileSync(sFile, `${generatePrivateKey()}\n`, { mode: 0o600 }); }
const S_KEY = readFileSync(sFile, "utf8").trim();
const D = privateKeyToAccount(D_KEY), KP = privateKeyToAccount(K_KEY), SG = privateKeyToAccount(S_KEY);
const N = Object.fromEntries([HOME, OP].map((id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RPC[id] } } });
  const transport = fallback(RPC[id].map((u) => http(u, { retryCount: 3, retryDelay: 800 })));
  return [id, { chain, pub: createPublicClient({ chain, transport, pollingInterval: 250 }), w: (a) => createWalletClient({ chain, account: a, transport }) }];
}));
async function send(id, acct, r) {
  const w = N[id].w(acct);
  const gas = r.abi ? await N[id].pub.estimateContractGas({ ...r, account: acct }).then((g) => (g * 13n) / 10n + 30_000n) : undefined;
  const hash = r.abi ? await w.writeContract({ ...r, account: acct, chain: N[id].chain, gas }) : await w.sendTransaction({ ...r, account: acct, chain: N[id].chain });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(rc.status, "success", `${r.functionName ?? "tx"} on ${id} reverted ${hash}`);
  return rc;
}
const COPY = hub.routers[OP], TOKEN = hub.token;
const bal = (id, t, who) => N[id].pub.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });
const WARP = parseAbi(["function transferRemote(uint32,bytes32,uint256) payable returns (bytes32)", "function quoteGasPayment(uint32) view returns (uint256)"]);
const MAILBOX = parseAbi(["function delivered(bytes32) view returns (bool)", "event DispatchId(bytes32 indexed messageId)"]);
const POOL_EXTRA = parseAbi(["function deposit(uint256 tokens, uint256 minShares) payable returns (uint256)", "function sharesOf(address) view returns (uint256)"]);

// ── 0. a pool from the first contract version (before review): take its LP back, keep its record ──
if (st.pool && st.poolVersion !== 3) {
  const old = parseAbi(["function sharesOf(address) view returns (uint256)", "function withdraw(uint256) returns (uint256, uint256)"]);
  const sh = await N[OP].pub.readContract({ address: st.pool, abi: old, functionName: "sharesOf", args: [D.address] }).catch(() => 0n);
  if (sh > 0n) await send(OP, D, { address: st.pool, abi: old, functionName: "withdraw", args: [sh] });
  st[`v${st.poolVersion ?? 1}`] = { pool: st.pool, poolTx: st.poolTx, run: st.run, lp: st.lp };
  for (const k of ["pool", "poolTx", "poolBlock", "run", "lp"]) delete st[k];
  save();
  log("earlier pool retired, LP withdrawn");
}

// ── 1. the pool on OP Sepolia ──
const art = JSON.parse(readFileSync(process.env.ORACLE_POOL_ARTIFACT || path.join(contracts, "out/UniOraclePool.sol/UniOraclePool.json"), "utf8"));
// testnet pools are $12 a side: limits scaled to them (ETH at a flat $3000 everywhere on testnets)
const limits = { maxFillTokens: parseEther("1500"), maxFillQuote: parseEther("0.0006"), windowTokensOut: parseEther("6000"), windowQuoteOut: parseEther("0.0025"), window: 60, maxTtl: 10, maxImpactBps: 1500, minFeeBps: 50, lpFeeBps: 10 };
if (!st.pool) {
  const w = N[OP].w(D);
  const h = await w.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [COPY, D.address, SG.address, KP.address, limits], account: D, chain: N[OP].chain });
  const rc = await N[OP].pub.waitForTransactionReceipt({ hash: h });
  st.pool = rc.contractAddress; st.poolTx = h; st.poolBlock = rc.blockNumber.toString(); st.poolVersion = 3; st.owner = D.address; st.signer = SG.address; st.keeper = KP.address; st.limits = limits;
  save();
  log("UniOraclePool on OP Sepolia", st.pool);
}
const POOL = st.pool;

// ── 2. LP inventory (the creator = the deployer): 4,000 tokens + ETH at the home price ──
const homePair = kt.pools[HOME];
const [r0, r1] = await N[HOME].pub.readContract({ address: homePair, abi: parseAbi(["function getReserves() view returns (uint112,uint112,uint32)"]), functionName: "getReserves" });
const t0 = await N[HOME].pub.readContract({ address: homePair, abi: parseAbi(["function token0() view returns (address)"]), functionName: "token0" });
const [hT, hQ] = t0.toLowerCase() === TOKEN.toLowerCase() ? [r0, r1] : [r1, r0];
const priceEth = Number(hQ) / Number(hT);
if ((await N[OP].pub.readContract({ address: POOL, abi: POOL_EXTRA, functionName: "sharesOf", args: [D.address] })) === 0n) {
  const want = parseEther("4000");
  const have = await bal(OP, COPY, D.address);
  if (have < want) {
    const a = await N[HOME].pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "allowance", args: [D.address, hub.routers[HOME]] });
    if (a < want) await send(HOME, D, { address: TOKEN, abi: erc20Abi, functionName: "approve", args: [hub.routers[HOME], maxUint256] });
    const fee = await N[HOME].pub.readContract({ address: hub.routers[HOME], abi: WARP, functionName: "quoteGasPayment", args: [OP] });
    const rc = await send(HOME, D, { address: hub.routers[HOME], abi: WARP, functionName: "transferRemote", args: [OP, pad(D.address, { size: 32 }), want - have], value: fee });
    const id = parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0].args.messageId;
    for (let i = 0; !(await N[OP].pub.readContract({ address: "0x6966b0E55883d49BFB24539356a2f8A673E02039", abi: MAILBOX, functionName: "delivered", args: [id] })); i++) {
      if (i > 150) throw new Error("seed move not delivered");
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
  await send(OP, D, { address: COPY, abi: erc20Abi, functionName: "approve", args: [POOL, maxUint256] });
  const eth = parseEther((4000 * priceEth).toFixed(18));
  await send(OP, D, { address: POOL, abi: POOL_EXTRA, functionName: "deposit", args: [want, 1n], value: eth });
  st.lp = { tokens: "4000", eth: formatEther(eth) };
  save();
  log("LP deposited", st.lp);
}

// ── 3. the keeper live: user trades on OP, mirrored onto Arbitrum ──
const stateDir = mkdtempSync(path.join(tmpdir(), "oracle-testnet-"));
const v2Home = { name: "Uniswap v2", router: kt.v2[HOME].router, factory: kt.v2[HOME].factory, wnative: WETH[HOME], feeBps: 30 };
const keeper = await createOracleKeeper({ home: { chainId: HOME, token: TOKEN, rpc: RPC[HOME], v2: v2Home }, pools: [{ chainId: OP, pool: POOL, token: COPY, rpc: RPC[OP], fromBlock: st.poolBlock }], spreadBps: 20, ttlS: 8, live: true, quoteBurst: 1e9, signerKey: S_KEY, keeperKey: K_KEY, stateDir, log });
const homePrice = async () => {
  const [a, b] = await N[HOME].pub.readContract({ address: homePair, abi: parseAbi(["function getReserves() view returns (uint112,uint112,uint32)"]), functionName: "getReserves" });
  return t0.toLowerCase() === TOKEN.toLowerCase() ? Number(b) / Number(a) : Number(a) / Number(b);
};
const remotePrice = async () => {
  const q = await keeper.quote({ chainId: OP, token: COPY, taker: D.address, side: "buy", maxIn: 1n });
  const [T, Q] = await N[OP].pub.readContract({ address: POOL, abi: ORACLE_POOL_ABI, functionName: "reservesFor", args: [q.quote.tokenReserve, q.quote.quoteReserve, q.quote.mirrored] });
  return Number(Q) / Number(T);
};
await keeper.tick();
const lp0 = { tokens: await bal(OP, COPY, POOL), eth: await N[OP].pub.getBalance({ address: POOL }) };
await send(OP, D, { address: COPY, abi: erc20Abi, functionName: "approve", args: [POOL, maxUint256] });
const rows = [];
const sides = ["buy", "sell", "buy", "buy", "sell", "buy", "sell", "sell"];
for (const [i, side] of sides.entries()) {
  const tq = performance.now();
  const q = await keeper.quote({ chainId: OP, token: COPY, taker: D.address, side, maxIn: side === "buy" ? parseEther("0.0002") : parseEther("400") });
  const tSigned = performance.now();
  const r = side === "buy"
    ? { address: POOL, abi: ORACLE_POOL_ABI, functionName: "buy", args: [q.quote, q.sig, 0n, D.address], value: parseEther("0.0002") }
    : { address: POOL, abi: ORACLE_POOL_ABI, functionName: "sell", args: [q.quote, q.sig, parseEther("400"), 0n, D.address] };
  const w = N[OP].w(D);
  const hash = await w.writeContract({ ...r, account: D, chain: N[OP].chain, gas: 400_000n });
  const tSent = performance.now();
  const rc = await N[OP].pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  const tFilled = performance.now();
  if (rc.status !== "success") { log(`fill ${i} reverted ${hash}`); rows.push({ i, side, reverted: hash }); continue; }
  const gapUnmirrored = (await remotePrice()) / (await homePrice()) - 1;
  const tm = performance.now();
  await keeper.tick();
  const mirrorMs = performance.now() - tm;
  const gapMirrored = (await remotePrice()) / (await homePrice()) - 1;
  rows.push({ i, side, hash, quoteMs: Math.round(tSigned - tq), submitMs: Math.round(tSent - tSigned), fillMs: Math.round(tFilled - tSigned), mirrorMs: Math.round(mirrorMs), gapUnmirrored, gapMirrored });
  log(`fill ${i} ${side}: quote ${Math.round(tSigned - tq)} ms, confirmed ${Math.round(tFilled - tSigned)} ms after signing; gap ${(gapUnmirrored * 100).toFixed(2)}% -> ${(gapMirrored * 100).toFixed(3)}% after a ${Math.round(mirrorMs)} ms mirror`);
}
// settle: the next ticks settle everything mirrored
for (let i = 0; i < 4; i++) await keeper.tick();
const owed = await Promise.all(["owedTokens", "owedQuote"].map((f) => N[OP].pub.readContract({ address: POOL, abi: ORACLE_POOL_ABI, functionName: f })));
const lp1 = { tokens: await bal(OP, COPY, POOL), eth: await N[OP].pub.getBalance({ address: POOL }) };
const stat = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? { n: s.length, p50: s[Math.floor(s.length / 2)], max: s[s.length - 1] } : null; };
const ok = rows.filter((r) => !r.reverted);
st.run = {
  at: new Date().toISOString(), rows,
  quoteMs: stat(ok.map((r) => r.quoteMs)), fillMs: stat(ok.map((r) => r.fillMs)), mirrorMs: stat(ok.map((r) => r.mirrorMs)),
  maxGapUnmirrored: Math.max(...ok.map((r) => Math.abs(r.gapUnmirrored))), maxGapMirrored: Math.max(...ok.map((r) => Math.abs(r.gapMirrored))),
  settle: { owedTokens: owed[0], owedQuote: owed[1], lpTokensBefore: lp0.tokens, lpTokensAfter: lp1.tokens, lpEthBefore: lp0.eth, lpEthAfter: lp1.eth },
  keeper: keeper.status(),
};
save();
assert.equal(owed[0], 0n);
assert.equal(owed[1], 0n);
assert.equal(lp1.tokens, lp0.tokens, "LP tokens restored");
log("ORACLE TESTNET REHEARSAL PASSED", js({ quoteMs: st.run.quoteMs, fillMs: st.run.fillMs, mirrorMs: st.run.mirrorMs, maxGapUnmirrored: st.run.maxGapUnmirrored, maxGapMirrored: st.run.maxGapMirrored }));
process.exit(0);
