// FORK PROOF of the oracle-anchored market (src/crosschain/UniOraclePool.sol + script/oracle-keeper.mjs): an Arc
// mainnet fork (the home pool: a live UniPad v4 launch, 1%/1%, through its real venue) and a Base mainnet fork (a
// UniOraclePool over the token's copy), the real UniWarpHub route between them. Stand-ins (anvil can't do better):
// Arc USDC is a 6-dp stub (as in UniDoorArcFork.t.sol), Base's Hyperlane ISM accepts everything so the real mailbox
// delivers what Arc dispatched. Measures: quote-to-fill latency, the price gap between the chains before and after
// each mirror under random load, the LPs' inventory after settlement, the keeper's P&L, cross-chain arbitrage
// attempts, and what a leaked signer key can take.
//   node --experimental-strip-types script/oracle-fork.mjs
// env: ARC_FORK_RPC, BASE_FORK_RPC, ORACLE_POOL_ARTIFACT (default out/UniOraclePool.sol/UniOraclePool.json), FLOW (40)
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, parseEther, parseUnits, formatUnits, maxUint256, keccak256, pad, toHex, parseEventLogs, encodeDeployData } = req("viem");
const { privateKeyToAccount, generatePrivateKey } = req("viem/accounts");
const G = await import(path.join(web, "lib/generated/uniWarpHub.ts"));
const H = await import(path.join(web, "lib/generated/hyperlaneCode.ts"));
const C = await import(path.join(web, "lib/multichain/core.ts"));
const IO = await import(path.join(web, "lib/multichain/keeperIo.ts"));
const { createOracleKeeper, ORACLE_POOL_ABI } = await import("./oracle-keeper.mjs");

const TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62"; // live UniPad Arc v4 launch, 1% buy / 1% sell
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const MAILBOX = { 5042: "0x7f50C5776722630a0024fAE05fDe8b47571D7B39", 8453: "0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D" };
const PORT = { 5042: Number(process.env.ARC_FORK_PORT || 18645), 8453: Number(process.env.BASE_FORK_PORT || 18646) };
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v));
const VENUE_ABI = parseAbi(["function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)", "function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)"]);
const WARP = parseAbi(["function transferRemote(uint32,bytes32,uint256) payable returns (bytes32)", "function quoteGasPayment(uint32) view returns (uint256)"]);
const MBX = parseAbi(["function owner() view returns (address)", "function setDefaultIsm(address)", "function process(bytes metadata, bytes message) payable", "event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)"]);
const STUB = parseAbi(["function mint(address to, uint256 amount) returns (bool)"]);
const POOL_EXTRA = parseAbi([
  "function deposit(uint256 tokens, uint256 minShares) payable returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
  "function setPaused(bool)",
]);
const dl = () => BigInt(Math.floor(Date.now() / 1000) + 3600);

const procs = [];
const cleanup = () => { if (process.env.KEEP_FORKS !== "1") for (const p of procs) p.kill("SIGKILL"); };
process.on("exit", cleanup);
const LIVE_GAS = {};
async function anvil(id, url) {
  const rpcCall0 = (m) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: [] }) }).then((r) => r.json()).then((j) => BigInt(j.result ?? "0x0")).catch(() => 0n);
  const live = await rpcCall0("eth_gasPrice"), tip = await rpcCall0("eth_maxPriorityFeePerGas");
  LIVE_GAS[id] = { gasPriceWei: live.toString(), tipWei: tip.toString() };
  // a port someone else holds would silently connect us to THEIR chain state: refuse
  const busy = await fetch(`http://127.0.0.1:${PORT[id]}`, { method: "POST", body: "{}" }).then(() => true).catch(() => false);
  if (busy) throw new Error(`port ${PORT[id]} is already in use (an old anvil?)`);
  const p = spawn("anvil", ["--fork-url", url, "--port", String(PORT[id]), "--chain-id", String(id), "--silent", "--no-rate-limit", "--timeout", "60000", "--base-fee", String(live > 2n ? live / 2n : 1n), "--gas-price", String(live)], { stdio: "ignore" });
  procs.push(p);
  const rpc = `http://127.0.0.1:${PORT[id]}`;
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc, { timeout: 120_000 }), pollingInterval: 200 });
  for (let i = 0; ; i++) { try { if ((await pub.getChainId()) === id) break; } catch {} if (i > 240) throw new Error(`anvil ${id} did not start`); await new Promise((r) => setTimeout(r, 500)); }
  const rpcCall = (method, params) => pub.request({ method, params });
  // plain receipt polling (viem's watcher missed receipts on these forks)
  const waitRc = async (hash) => {
    for (let i = 0; i < 600; i++) {
      const rc = await pub.getTransactionReceipt({ hash }).catch(() => null);
      if (rc) return rc;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`no receipt for ${hash}`);
  };
  const wallet = (key) => createWalletClient({ chain, account: privateKeyToAccount(key), transport: http(rpc, { timeout: 120_000 }) });
  const send = async (key, r) => {
    const w = wallet(key);
    const gas = await pub.estimateContractGas({ ...r, account: w.account }).then((g) => (g * 13n) / 10n + 30_000n).catch(() => undefined);
    const hash = await w.writeContract({ ...r, account: w.account, chain, gas, maxPriorityFeePerGas: tip || undefined });
    const rc = await waitRc(hash);
    assert.equal(rc.status, "success", `${r.functionName} reverted (${hash} on ${id})`);
    return rc;
  };
  const impersonate = async (who, r) => {
    await rpcCall("anvil_impersonateAccount", [who]);
    await rpcCall("anvil_setBalance", [who, toHex(parseEther("10"))]);
    const w = createWalletClient({ chain, account: who, transport: http(rpc) });
    const rc = await waitRc(await w.writeContract({ ...r, account: who, chain }));
    await rpcCall("anvil_stopImpersonatingAccount", [who]);
    assert.equal(rc.status, "success");
  };
  return { id, rpc, chain, pub, rpcCall, send, impersonate, wallet, waitRc };
}

const K = { creator: generatePrivateKey(), user: generatePrivateKey(), arber: generatePrivateKey(), keeper: generatePrivateKey(), signer: generatePrivateKey(), owner: generatePrivateKey(), guardian: generatePrivateKey() };
const A = Object.fromEntries(Object.entries(K).map(([k, v]) => [k, privateKeyToAccount(v).address]));

try {
  log("starting forks…");
  const arc = await anvil(5042, process.env.ARC_FORK_RPC || "https://arc.drpc.org");
  const base = await anvil(8453, process.env.BASE_FORK_RPC || "https://mainnet.base.org");
  const out = { arcBlock: Number(await arc.pub.getBlockNumber()), baseBlock: Number(await base.pub.getBlockNumber()), token: TOKEN, signer: A.signer, keeper: A.keeper, steps: [] };
  const step = (name, d) => { out.steps.push({ name, ...d }); log(name, js(d)); };

  // ── stand-ins and balances ──
  for (const c of [arc, base]) for (const who of Object.values(A)) await c.rpcCall("anvil_setBalance", [who, toHex(parseEther("100"))]);
  const stub = JSON.parse(readFileSync(path.join(contracts, "out/UniDoorArcFork.t.sol/ArcUsdcStub.json"), "utf8")).deployedBytecode.object;
  await arc.rpcCall("anvil_setCode", [USDC, stub]);
  for (const [who, amt] of [[POOL_MANAGER, 10_000_000], [A.creator, 20_000], [A.keeper, 5_000], [A.user, 100_000], [A.arber, 100_000]]) await arc.send(K.creator, { address: USDC, abi: STUB, functionName: "mint", args: [who, parseUnits(String(amt), 6)] });
  const ISM = "0x000000000000000000000000000000000000a11a";
  await base.rpcCall("anvil_setCode", [ISM, "0x600160005260206000f3"]);
  await base.impersonate(await base.pub.readContract({ address: MAILBOX[8453], abi: MBX, functionName: "owner" }), { address: MAILBOX[8453], abi: MBX, functionName: "setDefaultIsm", args: [ISM] });

  // ── hub + route ──
  for (const c of [arc, base]) {
    if (!(await c.pub.getCode({ address: G.HUB_MAINNET }))) {
      const w = c.wallet(K.creator);
      await c.waitRc(await w.sendTransaction({ to: G.HUB_DEPLOYER, data: G.HUB_MAINNET_DEPLOY_DATA, chain: c.chain, account: w.account }));
    }
  }
  const meta = await Promise.all(["name", "symbol", "decimals"].map((f) => arc.pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: f })));
  const spec = C.buildSpec({ home: 5042, token: TOKEN, name: meta[0], symbol: meta[1], decimals: meta[2], deployer: A.creator }, [5042, 8453], [], G.HUB_MAINNET_CHAINS.map((c) => c.domain));
  for (const c of [arc, base]) await c.send(K.creator, { address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, { ...spec, ext: [] }] });
  const salt = C.specSalt(spec);
  const homeRouter = await arc.pub.readContract({ address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "routerOfSalt", args: [salt] });
  const copy = await base.pub.readContract({ address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "routerOfSalt", args: [salt] });
  const bal = (c, t, who) => c.pub.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const moveToBase = async (key, amount) => {
    await arc.send(key, { address: TOKEN, abi: erc20Abi, functionName: "approve", args: [homeRouter, maxUint256] });
    const fee = await arc.pub.readContract({ address: homeRouter, abi: WARP, functionName: "quoteGasPayment", args: [8453] });
    const rc = await arc.send(key, { address: homeRouter, abi: WARP, functionName: "transferRemote", args: [8453, pad(privateKeyToAccount(key).address, { size: 32 }), amount], value: fee });
    const ev = parseEventLogs({ abi: MBX, logs: rc.logs, eventName: "Dispatch" })[0];
    await base.send(K.creator, { address: MAILBOX[8453], abi: MBX, functionName: "process", args: ["0x", ev.args.message] });
  };
  for (const who of ["creator", "keeper", "user", "arber"]) {
    await arc.send(K[who], { address: USDC, abi: erc20Abi, functionName: "approve", args: [VENUE, maxUint256] });
    await arc.send(K[who], { address: TOKEN, abi: erc20Abi, functionName: "approve", args: [VENUE, maxUint256] });
  }
  await arc.send(K.creator, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits("4000", 6), 0n, A.creator, dl()] });
  await arc.send(K.keeper, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits("1500", 6), 0n, A.keeper, dl()] });
  await moveToBase(K.creator, (await bal(arc, TOKEN, A.creator)) / 2n);
  await moveToBase(K.keeper, (await bal(arc, TOKEN, A.keeper)) / 2n);
  step("route live, seed + keeper float on Base", { copy, creatorOnBase: formatUnits(await bal(base, copy, A.creator), 18), keeperOnBase: formatUnits(await bal(base, copy, A.keeper), 18) });

  // ── the oracle pool on Base ──
  const art = JSON.parse(readFileSync(process.env.ORACLE_POOL_ARTIFACT || path.join(contracts, "out/UniOraclePool.sol/UniOraclePool.json"), "utf8"));
  const limits = { maxFillTokens: parseEther("60000000"), maxFillQuote: parseEther("0.5"), windowTokensOut: parseEther("300000000"), windowQuoteOut: parseEther("1.5"), window: 60, maxTtl: 5, maxImpactBps: 300, minFeeBps: 100, lpFeeBps: 10 };
  const ow = base.wallet(K.owner);
  const dh = await ow.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [copy, A.owner, A.signer, A.keeper, limits], account: ow.account, chain: base.chain });
  const poolRc = await base.waitRc(dh);
  const POOL = poolRc.contractAddress;
  await base.send(K.owner, { address: POOL, abi: parseAbi(["function setGuardian(address)"]), functionName: "setGuardian", args: [A.guardian] });
  const tmpK = await createOracleKeeper({ home: { chainId: 5042, token: TOKEN, rpc: [arc.rpc] }, pools: [{ chainId: 8453, pool: POOL, token: copy, rpc: [base.rpc] }], live: false, signerKey: K.signer, keeperKey: K.keeper, stateDir: mkdtempSync(path.join(tmpdir(), "oracle-tmp-")), log: () => {} });
  const ethUsd = await IO.nativeUsd(tmpK.ctxs, 8453);
  const homeRead = await IO.readArc(tmpK.ctxs[5042], TOKEN);
  const homePrice = () => IO.readArc(tmpK.ctxs[5042], TOKEN).then((r) => Number(r.quoteReserve) / 1e6 / (Number(r.tokenReserve) / 1e18));
  const p0 = Number(homeRead.quoteReserve) / 1e6 / (Number(homeRead.tokenReserve) / 1e18);
  const lpTokens = await bal(base, copy, A.creator);
  const lpEth = parseEther(((Number(lpTokens) / 1e18) * p0 / ethUsd).toFixed(18));
  await base.send(K.creator, { address: copy, abi: erc20Abi, functionName: "approve", args: [POOL, maxUint256] });
  await base.send(K.creator, { address: POOL, abi: POOL_EXTRA, functionName: "deposit", args: [lpTokens, 1n], value: lpEth });
  const lp0 = { tokens: await bal(base, copy, POOL), eth: await base.pub.getBalance({ address: POOL }) };
  step("oracle pool on Base, creator's inventory deposited", { pool: POOL, tokens: formatUnits(lp0.tokens, 18), eth: formatUnits(lp0.eth, 18), usdPerSide: ((Number(lpEth) / 1e18) * ethUsd).toFixed(2), homePriceUsd: p0, ethUsd });

  // ── the live keeper ──
  const stateDir = mkdtempSync(path.join(tmpdir(), "oracle-fork-"));
  const keeper = await createOracleKeeper({
    home: { chainId: 5042, token: TOKEN, rpc: [arc.rpc], ...LIVE_GAS[5042] }, pools: [{ chainId: 8453, pool: POOL, token: copy, rpc: [base.rpc], fromBlock: poolRc.blockNumber.toString(), ...LIVE_GAS[8453] }],
    spreadBps: 30, ttlS: 4, live: true, signerKey: K.signer, keeperKey: K.keeper, guardianKey: K.guardian, stateDir, log, quoteBurst: 1e9,
  });
  const remotePrice = async () => { // what a fresh quote prices against on Base right now, in USD
    const q = await keeper.quote({ chainId: 8453, token: copy, taker: A.user, side: "buy", maxIn: 1n });
    const [T, Q] = await base.pub.readContract({ address: POOL, abi: ORACLE_POOL_ABI, functionName: "reservesFor", args: [q.quote.tokenReserve, q.quote.quoteReserve, q.quote.mirrored] });
    return (Number(Q) / 1e18 / (Number(T) / 1e18)) * ethUsd;
  };
  const trade = async (who, side, amount) => {
    const t0 = performance.now();
    const q = await keeper.quote({ chainId: 8453, token: copy, taker: A[who], side, maxIn: amount });
    const tq = performance.now();
    const r = side === "buy"
      ? { address: POOL, abi: ORACLE_POOL_ABI, functionName: "buy", args: [q.quote, q.sig, 0n, A[who]], value: amount }
      : { address: POOL, abi: ORACLE_POOL_ABI, functionName: "sell", args: [q.quote, q.sig, amount, 0n, A[who]] };
    if (side === "sell") await base.send(K[who], { address: copy, abi: erc20Abi, functionName: "approve", args: [POOL, maxUint256] });
    const rc = await base.send(K[who], r);
    return { quoteMs: tq - t0, fillMs: performance.now() - tq, rc };
  };
  const gapNow = async () => (await remotePrice()) / (await homePrice()) - 1;
  const keeperBook = async () => {
    const px = await homePrice();
    const [u, ta, tb, e] = await Promise.all([bal(arc, USDC, A.keeper), bal(arc, TOKEN, A.keeper), bal(base, copy, A.keeper), base.pub.getBalance({ address: A.keeper })]);
    return { usd: Number(u) / 1e6 + (Number(e) / 1e18) * ethUsd + ((Number(ta) + Number(tb)) / 1e18) * px, usdc: Number(u) / 1e6, eth: Number(e) / 1e18, tokens: (Number(ta) + Number(tb)) / 1e18, px };
  };
  const book0 = await keeperBook();
  await keeper.tick();
  step("before any trade", { gap: await gapNow() });

  // ── one buy on Base: instant locally, mirrored onto Arc ──
  const t1 = await trade("user", "buy", parseEther("0.1"));
  const gapBefore = await gapNow();
  const tm = performance.now();
  await keeper.tick();
  const mirrorMs = performance.now() - tm;
  const gapAfter = await gapNow();
  step("user buys 0.1 ETH on Base", { quoteMs: t1.quoteMs.toFixed(1), fillMs: t1.fillMs.toFixed(1), gapUntilMirror: gapBefore, mirrorMs: mirrorMs.toFixed(0), gapAfterMirror: gapAfter });
  assert.ok(Math.abs(gapAfter) < 0.002, `after the mirror the chains agree (${gapAfter})`);

  // ── random load on both chains; the keeper mirrors every 3 remote fills (≈ a 1-2 s mirror delay at real speed) ──
  let seed = 5;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const FLOW = Number(process.env.FLOW || 40);
  const gapsUnmirrored = [], gapsMirrored = [], lat = [];
  await base.send(K.user, { address: copy, abi: erc20Abi, functionName: "approve", args: [POOL, maxUint256] });
  let pending = 0;
  for (let i = 0; i < FLOW; i++) {
    const usd = 20 + rnd() * 180, onBase = rnd() < 0.6, buy = rnd() < 0.5;
    try {
      if (onBase) {
        if (buy) lat.push((await trade("user", "buy", parseEther((usd / ethUsd).toFixed(18)))).fillMs);
        else { const have = await bal(base, copy, A.user); const amt = parseEther((usd / p0).toFixed(0)); if (have > 0n) lat.push((await trade("user", "sell", amt < have ? amt : have)).fillMs); }
        pending++;
      } else if (buy) await arc.send(K.user, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits(usd.toFixed(6), 6), 0n, A.user, dl()] });
      else { const have = await bal(arc, TOKEN, A.user); const amt = parseEther((usd / p0).toFixed(0)); if (have > 0n) await arc.send(K.user, { address: VENUE, abi: VENUE_ABI, functionName: "sell", args: [TOKEN, amt < have ? amt : have, 0n, A.user, dl()] }); }
    } catch (e) { log(`  flow ${i}: ${e.shortMessage ?? e.message}`); }
    gapsUnmirrored.push(Math.abs(await gapNow()));
    if (pending >= 3 || i === FLOW - 1) { await keeper.tick(); pending = 0; gapsMirrored.push(Math.abs(await gapNow())); }
  }
  const stat = (a) => { const s = [...a].sort((x, y) => x - y); return { n: s.length, mean: s.reduce((x, y) => x + y, 0) / s.length, p95: s[Math.floor(s.length * 0.95)], max: s[s.length - 1] }; };
  step("random load: 60% of trades on Base, mirrored every 3 Base fills", { gapAnyTime: stat(gapsUnmirrored), gapRightAfterMirror: stat(gapsMirrored), fillMs: stat(lat) });

  // ── settlement: the LPs' inventory comes back, plus their fee ──
  await keeper.tick();
  await keeper.tick();
  const owed = await Promise.all(["owedTokens", "owedQuote"].map((f) => base.pub.readContract({ address: POOL, abi: ORACLE_POOL_ABI, functionName: f })));
  const lp1 = { tokens: await bal(base, copy, POOL), eth: await base.pub.getBalance({ address: POOL }) };
  step("after settlement", { owedTokens: owed[0], owedQuote: owed[1], poolTokens: formatUnits(lp1.tokens, 18), poolEth: formatUnits(lp1.eth, 18), lpFeeEth: formatUnits(lp1.eth - lp0.eth, 18) });
  assert.equal(owed[0], 0n);
  assert.equal(owed[1], 0n);
  assert.equal(lp1.tokens, lp0.tokens, "tokens back exactly");
  assert.ok(lp1.eth >= lp0.eth, "gas coin back plus the LP fee");

  // a quiet market: nothing signed for 12 s, then an honest fill must not look like an attack (re-audit N1)
  await new Promise((r) => setTimeout(r, 12_000));
  await base.rpcCall("evm_mine", []); // live chains keep making blocks (anvil only on demand)
  await arc.rpcCall("evm_mine", []);
  await trade("user", "buy", parseEther("0.02"));
  await keeper.tick();
  step("quiet market, then an honest fill", { halted: keeper.status().halted });
  assert.deepEqual(keeper.status().halted, {}, "no false halt after a quiet spell");

  // the keeper's book after the user flow (before the attack section, which hands out stand-in tokens)
  const book1 = await keeperBook();
  // its token count is unchanged by mirroring (it buys on home what it hands over here, and the reverse), so the
  // price move doesn't flatter it: valued at the end price both times
  const pnlAtEndPrice = (book1.usdc - book0.usdc) + (book1.eth - book0.eth) * ethUsd + (book1.tokens - book0.tokens) * book1.px;
  step("keeper P&L over the user flow", { before: book0, after: book1, pnlUsdAtEndPrice: pnlAtEndPrice, note: "Arc gas paid in native USDC is not in the USDC ERC-20 view; Base gas is in the ETH line" });

  // ── arbitrage attempts ──
  // (a) buy on Base, the keeper mirrors, sell the same tokens on Arc at the moved price
  const arb0 = Number(await bal(arc, USDC, A.arber)) / 1e6 + (Number(await base.pub.getBalance({ address: A.arber })) / 1e18) * ethUsd;
  await base.send(K.arber, { address: copy, abi: erc20Abi, functionName: "approve", args: [POOL, maxUint256] });
  const ta = await trade("arber", "buy", parseEther("0.1"));
  const got = parseEventLogs({ abi: ORACLE_POOL_ABI, logs: ta.rc.logs, eventName: "Fill" })[0].args.amountOut;
  await keeper.tick();
  // the arber moves the tokens to Arc instantly here (no route delay: the best case for the attacker)
  await arc.send(K.creator, { address: TOKEN, abi: erc20Abi, functionName: "transfer", args: [A.arber, got] }); // stand-in for the move (creator pays it; we only score the arber's quote assets)
  await arc.send(K.arber, { address: VENUE, abi: VENUE_ABI, functionName: "sell", args: [TOKEN, got, 0n, A.arber, dl()] });
  const arb1 = Number(await bal(arc, USDC, A.arber)) / 1e6 + (Number(await base.pub.getBalance({ address: A.arber })) / 1e18) * ethUsd;
  // (b) buy on Arc first (home moves), then sell on Base right away: the next quote already carries the new home price
  const arcOut = await arc.pub.simulateContract({ account: A.arber, address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits("150", 6), 0n, A.arber, dl()] }).then((r) => r.result);
  await arc.send(K.arber, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits("150", 6), 0n, A.arber, dl()] });
  const ethBefore = await base.pub.getBalance({ address: A.arber });
  const onBase = await bal(base, copy, A.arber); // the tokens from (a), standing in for a move of the Arc ones
  const sold = onBase < arcOut ? onBase : arcOut;
  await trade("arber", "sell", sold);
  const ethGot = (Number((await base.pub.getBalance({ address: A.arber })) - ethBefore) / 1e18) * ethUsd;
  const spentB = 150 * Number(sold) / Number(arcOut);
  step("arbitrage attempts", {
    buyBaseSellArc: { spentUsd: 0.1 * ethUsd, pnlUsd: arb1 - arb0 },
    buyArcSellBase: { spentUsd: spentB, gotUsd: ethGot, pnlUsd: ethGot - spentB },
  });
  assert.ok(arb1 - arb0 < 0, "buy here, sell home: a loss");
  assert.ok(ethGot - spentB < 0, "buy home, sell here: a loss");

  // ── a leaked signer key: absurd prices, bounded by the window limits; the owner pauses ──
  const evil = privateKeyToAccount(K.signer);
  const steal = async (side) => {
    const now = (await base.pub.getBlock()).timestamp;
    const fills = await base.pub.readContract({ address: POOL, abi: ORACLE_POOL_ABI, functionName: "fills" });
    // sized to pass every per-fill check (the forge test's attack): a full fill of tokens for dust, or of gas coin for a few tokens
    // impact just under the pool's limit (bps - 10); reserves chosen so that this impact is one full fill
    const f = BigInt(limits.maxImpactBps - 10);
    const q = { taker: A.arber, tokenReserve: side === "buy" ? (limits.maxFillTokens * 10_000n) / f : 10n ** 6n, quoteReserve: side === "buy" ? 10n ** 9n : (limits.maxFillQuote * 10_000n) / f, mirrored: fills, issuedAt: now, expiry: now + 4n, feeBps: 100, side: side === "buy" ? 1 : 2, maxIn: 2n ** 255n, nonce: BigInt(Math.floor(Math.random() * 1e15)) };
    const sig = await evil.signTypedData({ domain: { name: "UniOraclePool", version: "1", chainId: 8453, verifyingContract: POOL }, types: (await import("./oracle-keeper.mjs")).QUOTE_TYPES, primaryType: "Quote", message: q });
    const r = side === "buy" ? { functionName: "buy", args: [q, sig, 0n, A.arber], value: (10n ** 9n * f) / (10_000n - f) } : { functionName: "sell", args: [q, sig, (10n ** 6n * f) / 10_000n, 0n, A.arber] };
    try { const rc = await base.send(K.arber, { address: POOL, abi: ORACLE_POOL_ABI, ...r }); return parseEventLogs({ abi: ORACLE_POOL_ABI, logs: rc.logs, eventName: "Fill" })[0].args.amountOut; } catch (e) { log(`  steal ${side}: ${(e.shortMessage ?? e.message).split("\n").slice(-1)[0].slice(0, 160)} | ${String(e.details ?? "").slice(0, 120)}`); return 0n; }
  };
  // (1) with the watchdog: the keeper's next tick sees a fill priced far from home and the guardian pauses
  let tokTaken = 0n, ethTaken = 0n;
  for (let i = 0; i < 6; i++) { tokTaken += await steal("buy"); await keeper.tick(); ethTaken += await steal("sell"); await keeper.tick(); }
  const pausedByGuardian = await base.pub.readContract({ address: POOL, abi: ORACLE_POOL_ABI, functionName: "paused" });
  step("leaked signer key WITH the watchdog (keeper tick between attempts)", { tokensTaken: formatUnits(tokTaken, 18), tokensTakenUsd: (Number(tokTaken) / 1e18) * p0, ethTaken: formatUnits(ethTaken, 18), ethTakenUsd: (Number(ethTaken) / 1e18) * ethUsd, pausedByGuardian });
  assert.equal(pausedByGuardian, true);
  // (2) without it (the watchdog down too): the window limits are the bound until the owner pauses
  await base.send(K.owner, { address: POOL, abi: POOL_EXTRA, functionName: "setPaused", args: [false] });
  await base.rpcCall("evm_increaseTime", [61]);
  await base.rpcCall("evm_mine", []);
  tokTaken = 0n; ethTaken = 0n;
  for (let i = 0; i < 12; i++) { tokTaken += await steal("buy"); ethTaken += await steal("sell"); }
  await base.send(K.owner, { address: POOL, abi: POOL_EXTRA, functionName: "setPaused", args: [true] });
  const afterPause = await steal("buy");
  step("leaked signer key, NO watchdog: one window, then the owner pauses", { tokensTaken: formatUnits(tokTaken, 18), tokensTakenUsd: (Number(tokTaken) / 1e18) * p0, ethTaken: formatUnits(ethTaken, 18), ethTakenUsd: (Number(ethTaken) / 1e18) * ethUsd, windowCaps: { tokens: formatUnits(limits.windowTokensOut, 18), eth: formatUnits(limits.windowQuoteOut, 18) }, afterPause: afterPause.toString() });
  assert.ok(tokTaken <= limits.windowTokensOut && ethTaken <= limits.windowQuoteOut);
  assert.equal(afterPause, 0n);

  // ── the keeper's P&L (home price, ETH at the feed) over everything above ──
  const rows = readFileSync(path.join(stateDir, "oracle-ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  out.keeper = keeper.status();
  out.ledger = { mirrors: rows.filter((r) => r.kind === "mirror").length, settles: rows.filter((r) => r.kind === "settle").length, failed: rows.filter((r) => r.kind === "mirrorFailed").length };
  writeFileSync(path.join(contracts, "crosschain/oracle-fork.json"), js(out));
  log("ORACLE FORK PROOF PASSED", js(out.ledger), js(out.keeper.lagMs));
} finally {
  cleanup();
}
