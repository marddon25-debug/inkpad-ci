// FORK PROOF of the price-alignment keeper: an Arc mainnet fork + a Base mainnet fork (two anvils), the REAL contracts:
// the UniWarpHub (deployed through the deterministic deployer like mainnet will be), the token's route on both chains,
// a live UniPad Arc v4 launch (1%/1% fees) traded through its real venue and quoted by the real V4Quoter, Uniswap v2 on
// Base, Hyperlane's real mailboxes, Circle's real CCTP V2 contracts. Stand-ins, the minimum anvil needs:
//   - Arc USDC is a 6-dp ERC-20 at its address (the real one runs on native precompiles anvil can't execute; same as
//     test/crosschain/UniDoorArcFork.t.sol); the v4 PoolManager is credited stub USDC to pay sells out;
//   - Base's Hyperlane default ISM is swapped for an accept-all one (impersonating the mailbox owner), so a message the
//     Arc mailbox really dispatched is delivered by the real Base mailbox's process();
//   - one extra CCTP attester on Arc (impersonating the attester manager, threshold 1), so a burn on Base can be minted
//     on Arc; the attestation fills the nonce + finality fields like Circle's service does.
// Then: seed the Base pool at the Arc price, a real buy on Base opens a gap, the keeper (live, its own key) closes it
// inside the fee band; a real sell the other way; a token rebalance through the route; a USDC rebalance Base -> Arc.
//   node --experimental-strip-types scripts/multichain-keeper-fork.mjs
// env: ARC_FORK_RPC (https://arc.drpc.org), BASE_FORK_RPC (https://mainnet.base.org). Results: contracts/crosschain/keeper-fork.json
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, parseEther, parseUnits, formatUnits, maxUint256, keccak256, concat, slice, pad, toHex, parseEventLogs } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");
const C = await import("../lib/multichain/core.ts");
const A = await import("../lib/multichain/arb.ts");
const { createKeeper } = await import("./multichain-keeper.mjs");

const root = new URL("../../", import.meta.url);
const TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62"; // a live UniPad Arc v4 launch, 1% buy / 1% sell
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const ARC_MT = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const BASE = { router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24", weth: "0x4200000000000000000000000000000000000006", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" };
const MAILBOX = { 5042: "0x7f50C5776722630a0024fAE05fDe8b47571D7B39", 8453: "0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D" };
const PORT = { 5042: Number(process.env.ARC_FORK_PORT || 18645), 8453: Number(process.env.BASE_FORK_PORT || 18646) };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const VENUE_ABI = parseAbi(["function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)"]);
const WARP = parseAbi(["function transferRemote(uint32,bytes32,uint256) payable returns (bytes32)", "function quoteGasPayment(uint32) view returns (uint256)"]);
const MBX = parseAbi(["function owner() view returns (address)", "function setDefaultIsm(address)", "function process(bytes metadata, bytes message) payable", "function delivered(bytes32) view returns (bool)", "event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)"]);
const V2 = parseAbi([
  "function addLiquidityETH(address token,uint256 amountTokenDesired,uint256 amountTokenMin,uint256 amountETHMin,address to,uint256 deadline) payable returns (uint256,uint256,uint256)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
]);
const MT = parseAbi(["function attesterManager() view returns (address)", "function enableAttester(address)", "function setSignatureThreshold(uint256)", "event MessageSent(bytes message)"]);
const STUB = parseAbi(["function mint(address to, uint256 amount) returns (bool)"]);
const dl = () => BigInt(Math.floor(Date.now() / 1000) + 3600);

// ── two anvils ──
const procs = [];
const LIVE_GAS = {}; // the live chains' gas price + tip: anvil answers a 1 gwei tip, ~160x Base's
async function anvil(id, url) {
  // the live chain's gas price, so the keeper's gas-vs-profit decisions (and the measured band) are the mainnet ones
  const live = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] }) }).then((r) => r.json()).then((j) => BigInt(j.result));
  const fee = String(live > 2n ? live / 2n : 1n);
  const liveTip = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_maxPriorityFeePerGas", params: [] }) }).then((r) => r.json()).then((j) => BigInt(j.result ?? "0x0")).catch(() => 0n);
  LIVE_GAS[id] = { gasPriceWei: live.toString(), tipWei: liveTip.toString() };
  const p = spawn("anvil", ["--fork-url", url, "--port", String(PORT[id]), "--chain-id", String(id), "--silent", "--no-rate-limit", "--timeout", "60000", "--base-fee", fee, "--gas-price", String(live)], { stdio: "ignore" });
  procs.push(p);
  const rpc = `http://127.0.0.1:${PORT[id]}`;
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc, { timeout: 120_000 }) });
  for (let i = 0; ; i++) { try { if ((await pub.getChainId()) === id) break; } catch {} if (i > 240) throw new Error(`anvil on ${PORT[id]} did not start`); await new Promise((r) => setTimeout(r, 500)); }
  const rpcCall = (method, params) => pub.request({ method, params });
  const wallet = (key) => createWalletClient({ chain, account: privateKeyToAccount(key), transport: http(rpc, { timeout: 120_000 }) });
  const send = async (key, req) => {
    const w = wallet(key);
    const gas = await pub.estimateContractGas({ ...req, account: w.account }).then((g) => (g * 13n) / 10n + 30_000n).catch(() => undefined);
    const hash = await w.writeContract({ ...req, account: w.account, chain, gas });
    const rc = await pub.waitForTransactionReceipt({ hash });
    assert.equal(rc.status, "success", `${req.functionName} reverted (${hash} on ${id})`);
    return rc;
  };
  const impersonate = async (who, req) => {
    await rpcCall("anvil_impersonateAccount", [who]);
    await rpcCall("anvil_setBalance", [who, toHex(parseEther("10"))]);
    const w = createWalletClient({ chain, account: who, transport: http(rpc) });
    const hash = await w.writeContract({ ...req, account: who, chain });
    const rc = await pub.waitForTransactionReceipt({ hash });
    await rpcCall("anvil_stopImpersonatingAccount", [who]);
    assert.equal(rc.status, "success", `${req.functionName} (as ${who}) reverted`);
    return rc;
  };
  return { id, rpc, chain, pub, rpcCall, send, impersonate, wallet };
}
const cleanup = () => { if (process.env.KEEP_FORKS !== "1") for (const p of procs) p.kill("SIGKILL"); };
process.on("exit", cleanup);

// fresh keys: anvil's well-known accounts carry EIP-7702 delegate code on Base and Arc mainnet (sweepers), forked along
const CREATOR = generatePrivateKey();
const USER = generatePrivateKey();
const KEEPER = generatePrivateKey();
const creator = privateKeyToAccount(CREATOR).address, user = privateKeyToAccount(USER).address, keeperAddr = privateKeyToAccount(KEEPER).address;
const attester = privateKeyToAccount(generatePrivateKey());

try {
  log("starting forks…");
  const arc = await anvil(5042, process.env.ARC_FORK_RPC || "https://arc.drpc.org");
  const base = await anvil(8453, process.env.BASE_FORK_RPC || "https://mainnet.base.org");
  const out = { arcBlock: Number(await arc.pub.getBlockNumber()), baseBlock: Number(await base.pub.getBlockNumber()), token: TOKEN, keeper: keeperAddr, steps: [] };
  const step = (name, data) => { out.steps.push({ name, ...data }); log(name, JSON.stringify(data, (k, v) => (typeof v === "bigint" ? v.toString() : v))); };

  // ── stand-ins ──
  const stub = JSON.parse(readFileSync(new URL("contracts/out/UniDoorArcFork.t.sol/ArcUsdcStub.json", root), "utf8")).deployedBytecode.object;
  await arc.rpcCall("anvil_setCode", [USDC, stub]);
  for (const c of [arc, base]) for (const who of [creator, user]) await c.rpcCall("anvil_setBalance", [who, toHex(parseEther("100"))]);
  for (const [who, amt] of [[POOL_MANAGER, 10_000_000], [creator, 20_000], [keeperAddr, 3_000]]) await arc.send(CREATOR, { address: USDC, abi: STUB, functionName: "mint", args: [who, parseUnits(String(amt), 6)] });
  await arc.rpcCall("anvil_setBalance", [keeperAddr, toHex(parseEther("50"))]); // Arc gas (USDC-as-gas: a separate balance on anvil)
  await base.rpcCall("anvil_setBalance", [keeperAddr, toHex(parseEther("1"))]);
  const ISM = "0x000000000000000000000000000000000000a11a";
  await base.rpcCall("anvil_setCode", [ISM, "0x600160005260206000f3"]); // returns true to anything
  await base.impersonate(await base.pub.readContract({ address: MAILBOX[8453], abi: MBX, functionName: "owner" }), { address: MAILBOX[8453], abi: MBX, functionName: "setDefaultIsm", args: [ISM] });
  const mgr = await arc.pub.readContract({ address: ARC_MT, abi: MT, functionName: "attesterManager" });
  await arc.impersonate(mgr, { address: ARC_MT, abi: MT, functionName: "enableAttester", args: [attester.address] });
  await arc.impersonate(mgr, { address: ARC_MT, abi: MT, functionName: "setSignatureThreshold", args: [1n] });

  // ── hub + route on both chains (the same calls the app and the owner send) ──
  for (const c of [arc, base]) {
    if (!(await c.pub.getCode({ address: G.HUB_MAINNET }))) {
      const w = c.wallet(CREATOR);
      const h = await w.sendTransaction({ to: G.HUB_DEPLOYER, data: G.HUB_MAINNET_DEPLOY_DATA, chain: c.chain, account: w.account });
      await c.pub.waitForTransactionReceipt({ hash: h });
    }
    assert.ok((await c.pub.getCode({ address: G.HUB_MAINNET }))?.length > 2, "hub deployed");
  }
  const meta = await Promise.all(["name", "symbol", "decimals"].map((f) => arc.pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: f })));
  const spec = C.buildSpec({ home: 5042, token: TOKEN, name: meta[0], symbol: meta[1], decimals: meta[2], deployer: creator }, [5042, 8453], [], G.HUB_MAINNET_CHAINS.map((c) => c.domain));
  const specArg = { ...spec, ext: [] };
  for (const c of [arc, base]) await c.send(CREATOR, { address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, specArg] });
  const salt = C.specSalt(spec);
  const homeRouter = await arc.pub.readContract({ address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "routerOfSalt", args: [salt] });
  const copy = await base.pub.readContract({ address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "routerOfSalt", args: [salt] });
  step("route live", { salt, homeRouter, baseCopy: copy });

  // Hyperlane delivery: the message the Arc mailbox dispatched, processed by the real Base mailbox
  const relay = async (rc, to) => {
    const ev = parseEventLogs({ abi: MBX, logs: rc.logs, eventName: "Dispatch" })[0];
    const dst = to === 8453 ? base : arc;
    await dst.send(CREATOR, { address: MAILBOX[to], abi: MBX, functionName: "process", args: ["0x", ev.args.message] });
    return keccak256(ev.args.message);
  };
  const move = async (key, from, amount, isHome) => {
    const src = from === 5042 ? arc : base, router = from === 5042 ? homeRouter : copy, to = from === 5042 ? 8453 : 5042;
    if (isHome) await src.send(key, { address: TOKEN, abi: erc20Abi, functionName: "approve", args: [homeRouter, maxUint256] });
    const fee = await src.pub.readContract({ address: router, abi: WARP, functionName: "quoteGasPayment", args: [to] });
    const rc = await src.send(key, { address: router, abi: WARP, functionName: "transferRemote", args: [to, pad(privateKeyToAccount(key).address, { size: 32 }), amount], value: fee });
    return relay(rc, to);
  };

  // ── creator: opening buy on Arc, seed tokens to Base, Base pool at the Arc price ──
  await arc.send(CREATOR, { address: USDC, abi: erc20Abi, functionName: "approve", args: [VENUE, maxUint256] });
  await arc.send(CREATOR, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits("4000", 6), 0n, creator, dl()] });
  const bal = (c, t, who) => c.pub.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const seedTokens = (await bal(arc, TOKEN, creator)) / 2n;
  await move(CREATOR, 5042, seedTokens, true);
  assert.equal(await bal(base, copy, creator), seedTokens, "seed delivered on Base 1:1");
  // ── keeper inventory (bought before the Base pool is priced, so its buy is in the Arc price): Arc USDC (minted above), tokens on Arc (bought), tokens on Base (through the route), Base ETH ──
  await arc.send(KEEPER, { address: USDC, abi: erc20Abi, functionName: "approve", args: [VENUE, maxUint256] });
  await arc.send(KEEPER, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits("1000", 6), 0n, keeperAddr, dl()] });
  await move(KEEPER, 5042, (await bal(arc, TOKEN, keeperAddr)) / 2n, true);
  const keeper0 = await createKeeper({ net: "fork", hub: G.HUB_MAINNET, chains: { 5042: { rpc: [arc.rpc] }, 8453: { rpc: [base.rpc] } }, tokens: [{ home: 5042, token: TOKEN, creator }], key: KEEPER, live: false, stateDir: mkdtempSync(path.join(tmpdir(), "keeper-fork-dry-")), log: () => {} });
  const ethUsd = await (await import("../lib/multichain/keeperIo.ts")).nativeUsd(keeper0.ctxs, 8453);
  const homeRead = await (await import("../lib/multichain/keeperIo.ts")).readArc(keeper0.ctxs[5042], TOKEN);
  const arcPrice = Number(homeRead.quoteReserve) / 1e6 / (Number(homeRead.tokenReserve) / 1e18);
  const ethSeed = parseEther(((Number(seedTokens) / 1e18) * arcPrice / ethUsd).toFixed(18));
  await base.send(CREATOR, { address: copy, abi: erc20Abi, functionName: "approve", args: [BASE.router, maxUint256] });
  await base.send(CREATOR, { address: BASE.router, abi: V2, functionName: "addLiquidityETH", args: [copy, seedTokens, 0n, 0n, creator, dl()], value: ethSeed });
  step("Base pool seeded at the Arc price", { tokens: formatUnits(seedTokens, 18), eth: formatUnits(ethSeed, 18), usdPerSide: ((Number(ethSeed) / 1e18) * ethUsd).toFixed(2), ethUsd, arcPriceUsd: arcPrice });


  const stateDir = mkdtempSync(path.join(tmpdir(), "keeper-fork-"));
  const keeper = await createKeeper({
    net: "fork", hub: G.HUB_MAINNET, chains: { 5042: { rpc: [arc.rpc], ...LIVE_GAS[5042] }, 8453: { rpc: [base.rpc], ...LIVE_GAS[8453] } }, tokens: [{ home: 5042, token: TOKEN, creator }],
    key: KEEPER, live: true, stateDir, caps: { maxTradeUsd: 1_000, minProfitUsd: 0.05 }, maxRebalanceUsd: 100,
    // the fork's attestation service: the burn's message with the nonce + finality Circle fills in, signed by our attester
    attest: async (src, hash) => {
      const rc = await src.pub.getTransactionReceipt({ hash });
      let m = parseEventLogs({ abi: MT, logs: rc.logs, eventName: "MessageSent" })[0].args.message;
      m = concat([slice(m, 0, 12), keccak256(hash), slice(m, 44, 144), pad(toHex(2000), { size: 4 }), slice(m, 148)]);
      return { message: m, attestation: await attester.sign({ hash: keccak256(m) }) };
    },
  });
  // the fork's Hyperlane relayer: every route move the keeper sends is processed by the real Base/Arc mailbox
  const relayed = new Set();
  const relayPending = async () => {
    for (const line of readFileSync(path.join(stateDir, "keeper-ledger.jsonl"), "utf8").trim().split("\n")) {
      const r = line ? JSON.parse(line) : null;
      if (r?.kind !== "move" || relayed.has(r.hash)) continue;
      relayed.add(r.hash);
      await relay(await (r.from === 5042 ? arc : base).pub.getTransactionReceipt({ hash: r.hash }), r.to);
    }
  };
  const gapNow = async () => { const s = await keeper.tick(); await relayPending().catch(() => {}); return s.tokens[TOKEN]; };
  const t0 = await gapNow();
  step("keeper, before any trade", { gap: t0.rows[0].gap, note: t0.rows[0].note });
  assert.equal(t0.rows[0].note, "inside the fee band");

  // ── a real buy on Base opens a gap; the keeper closes it inside the band ──
  await base.send(USER, { address: BASE.router, abi: V2, functionName: "swapExactETHForTokens", args: [0n, [BASE.weth, copy], user, dl()], value: parseEther("0.12") });
  const t1 = await gapNow();
  const r1 = t1.rows[0];
  assert.equal(r1.note, "traded", JSON.stringify(r1, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
  const t1b = await gapNow();
  const b1 = keeper.status();
  step("user bought 0.12 ETH on Base -> keeper", { gapBefore: r1.gap, buyOn: r1.plan.buyOn, sellOn: r1.plan.sellOn, spendUsd: r1.plan.spendUsd, pnlUsd: r1.pnlUsd, gapAfter: t1b.rows[0].gap, noteAfter: t1b.rows[0].note });
  assert.equal(t1b.rows[0].note, "inside the fee band");
  assert.ok(r1.pnlUsd > 0, "the arb paid");

  // ── a real sell on Base the other way ──
  const userTokens = await bal(base, copy, user);
  await base.send(USER, { address: copy, abi: erc20Abi, functionName: "approve", args: [BASE.router, maxUint256] });
  await base.send(USER, { address: BASE.router, abi: V2, functionName: "swapExactTokensForETH", args: [userTokens, 0n, [copy, BASE.weth], user, dl()] });
  const t2 = await gapNow();
  const r2 = t2.rows[0];
  assert.equal(r2.note, "traded", JSON.stringify(r2, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
  const t2b = await gapNow();
  step("user sold on Base -> keeper", { gapBefore: r2.gap, buyOn: r2.plan.buyOn, sellOn: r2.plan.sellOn, spendUsd: r2.plan.spendUsd, pnlUsd: r2.pnlUsd, gapAfter: t2b.rows[0].gap, noteAfter: t2b.rows[0].note });
  assert.equal(t2b.rows[0].note, "inside the fee band");

  // ── random retail flow on both chains, keeper after every trade: the measured band ──
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  await arc.send(USER, { address: USDC, abi: STUB, functionName: "mint", args: [user, parseUnits("100000", 6)] });
  await arc.send(USER, { address: USDC, abi: erc20Abi, functionName: "approve", args: [VENUE, maxUint256] });
  await arc.send(USER, { address: TOKEN, abi: erc20Abi, functionName: "approve", args: [VENUE, maxUint256] });
  const SELL = parseAbi(["function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)"]);
  const gapsAfter = [];
  const FLOW = Number(process.env.FORK_FLOW || 24);
  for (let i = 0; i < FLOW; i++) {
    const usd = 20 + rnd() * 180, onBase = rnd() < 0.5, buy = rnd() < 0.5;
    if (onBase) {
      if (buy) await base.send(USER, { address: BASE.router, abi: V2, functionName: "swapExactETHForTokens", args: [0n, [BASE.weth, copy], user, dl()], value: parseEther((usd / ethUsd).toFixed(18)) });
      else { const have = await bal(base, copy, user); const amt = parseEther((usd / arcPrice).toFixed(0)); if (have > 0n) await base.send(USER, { address: BASE.router, abi: V2, functionName: "swapExactTokensForETH", args: [amt < have ? amt : have, 0n, [copy, BASE.weth], user, dl()] }); }
    } else if (buy) await arc.send(USER, { address: VENUE, abi: VENUE_ABI, functionName: "buy", args: [TOKEN, parseUnits(usd.toFixed(6), 6), 0n, user, dl()] });
    else { const have = await bal(arc, TOKEN, user); const amt = parseEther((usd / arcPrice).toFixed(0)); if (have > 0n) await arc.send(USER, { address: VENUE, abi: SELL, functionName: "sell", args: [TOKEN, amt < have ? amt : have, 0n, user, dl()] }); }
    const s = await gapNow();
    const after = (await gapNow()).rows[0];
    gapsAfter.push(Math.abs(after.gap));
    if (Math.abs(after.gap) > 0.0131) log(`  flow ${i}: left at ${(after.gap * 100).toFixed(2)}%: ${after.note}`);
    if (s.rows[0].note === "traded") log(`  flow ${i}: ${onBase ? "Base" : "Arc"} ${buy ? "buy" : "sell"} $${usd.toFixed(0)} -> gap ${(s.rows[0].gap * 100).toFixed(2)}% traded, now ${(after.gap * 100).toFixed(2)}%`);
  }
  gapsAfter.sort((a, b) => a - b);
  const st = keeper.status();
  step("random flow, keeper after every trade", { trades: FLOW, meanGapAfter: gapsAfter.reduce((s, g) => s + g, 0) / gapsAfter.length, p95GapAfter: gapsAfter[Math.floor(gapsAfter.length * 0.95)], maxGapAfter: gapsAfter[gapsAfter.length - 1], pnlTodayUsd: st.health.day.pnlUsd, lossTodayUsd: st.health.day.lossUsd, spentUsd: st.health.day.spentUsd });

  // ── rebalance: tokens through the route (Arc -> Base), delivered by the real mailbox ──
  const tk = [...keeper.tokens.values()][0];
  const invNow = (await gapNow()).inventory;
  tk.targets = { 5042: { tokens: 1, quoteUsd: 1 }, 8453: { tokens: invNow[8453].tokens * 4, quoteUsd: 1 } };
  const before = await bal(base, copy, keeperAddr);
  await keeper.tick();
  const ledgerRows = readFileSync(path.join(stateDir, "keeper-ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const mv = ledgerRows.filter((r) => r.kind === "move").at(-1);
  assert.ok(mv, "a route move was sent");
  await relayPending();
  await keeper.tick();
  const delivered = readFileSync(path.join(stateDir, "keeper-ledger.jsonl"), "utf8").includes('"moveDone"');
  step("token rebalance Arc -> Base through the route", { amount: formatUnits(BigInt(mv.amount), 18), tx: mv.hash, baseBefore: formatUnits(before, 18), baseAfter: formatUnits(await bal(base, copy, keeperAddr), 18), keeperSawDelivery: delivered });
  assert.ok(delivered);

  // ── rebalance: USDC Base -> Arc through CCTP (ETH -> USDC on Base's v2, burn, attest, mint on Arc) ──
  process.env.KEEPER_REBALANCE_QUOTE = "1";
  const usdcBefore = await bal(arc, USDC, keeperAddr);
  tk.targets = { 5042: { tokens: 1, quoteUsd: Number(usdcBefore) / 1e6 * 4 }, 8453: { tokens: 1, quoteUsd: 100 } };
  await keeper.tick(); // swap ETH -> USDC on Base, burn; the same tick's settle attests + mints on Arc
  delete process.env.KEEPER_REBALANCE_QUOTE;
  tk.targets = { 5042: { tokens: 1, quoteUsd: 1 }, 8453: { tokens: 1, quoteUsd: 1 } };
  const cctpRows = readFileSync(path.join(stateDir, "keeper-ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.kind === "cctp");
  const burn = cctpRows.find((r) => r.stage === "burned");
  assert.ok(burn, "a CCTP burn was sent");
  if (!cctpRows.some((r) => r.stage === "done")) await keeper.tick();
  const usdcAfter = await bal(arc, USDC, keeperAddr);
  step("USDC rebalance Base -> Arc through CCTP V2", { burned: formatUnits(BigInt(burn.amount), 6), burnTx: burn.hash, arcUsdcBefore: formatUnits(usdcBefore, 6), arcUsdcAfter: formatUnits(usdcAfter, 6) });
  assert.equal(usdcAfter - usdcBefore, BigInt(burn.amount), "minted 1:1 on Arc");

  // ── kill switch: nothing is sent while it is on ──
  keeper.kill();
  await base.send(USER, { address: BASE.router, abi: V2, functionName: "swapExactETHForTokens", args: [0n, [BASE.weth, copy], user, dl()], value: parseEther("0.08") });
  const k = await gapNow();
  step("kill switch on, gap opened", { gap: k.rows[0].gap, note: k.rows[0].note });
  assert.match(k.rows[0].note, /stopped: kill switch on/);
  keeper.resume();
  const k2 = await gapNow();
  assert.equal(k2.rows[0].note, "traded");

  const fin = keeper.status();
  out.summary = { band: fin.band, health: fin.health };
  writeFileSync(new URL("contracts/crosschain/keeper-fork.json", root), JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  log("FORK PROOF PASSED", JSON.stringify(out.summary.health.day));
} finally {
  cleanup();
}
