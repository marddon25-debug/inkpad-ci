// The Express bot: keeps MirrorExpress (Arc) stocked from what buyers pay, no pool, no platform liquidity.
// Each tick: read the chains -> planTick (mirror-filler-plan.mjs) -> send. Its key is the Express
// `operator`, the same EOA on Arc and Robinhood Chain (where redeemed real tokens are released to it).
// It can only move FREE funds, bounded by the Express's daily operator limit; escrow is out of reach.
//
//   node script/mirror-filler.mjs [--once] [--dry]
// env: MIRROR_APP_FILE (default web/lib/generated/mirrors-mainnet.json), OPERATOR_KEY_FILE (default
//      .secrets/mirrors-operator.key), STATE_FILE (default contracts/ops/mirrors-mainnet-2026-10-27/filler-state.json),
//      BUFFER_USD (stock kept ready per Uni token: a number or JSON {"TSLA":25}; default 0 = pure buy-through),
//      USDC_BUFFER_USD (USDC kept for instant sells, 25), MIN_LOT_USD (20), MAX_BUY_USD (2000),
//      TAKE_ABOVE_USD (20), DAILY_USD (5000), TICK_S (30), ARC_RPC_URL / RH_RPC_URL (one host each, e.g. forks)
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planTick } from "./mirror-filler-plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, fallback, http, getAddress, parseAbi, erc20Abi } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

const once = process.argv.includes("--once");
const dry = process.argv.includes("--dry");
const app = JSON.parse(readFileSync(process.env.MIRROR_APP_FILE || path.join(web, "lib/generated/mirrors-mainnet.json"), "utf8"));
const STATE = process.env.STATE_FILE || path.join(contracts, "ops/mirrors-mainnet-2026-10-27/filler-state.json");
const key = readFileSync(process.env.OPERATOR_KEY_FILE || path.join(contracts, ".secrets/mirrors-operator.key"), "utf8").match(/(0x[0-9a-fA-F]{64})/)[1];
const acct = privateKeyToAccount(key);
const num = (k, d) => (process.env[k] ? Number(process.env[k]) : d);
const cfg = {
  bufferUsd: process.env.BUFFER_USD ? (process.env.BUFFER_USD.trim().startsWith("{") ? JSON.parse(process.env.BUFFER_USD) : Number(process.env.BUFFER_USD)) : 0,
  usdcBufferUsd: num("USDC_BUFFER_USD", 25),
  minLotUsd: num("MIN_LOT_USD", 20),
  maxBuyUsd: num("MAX_BUY_USD", 2000),
  takeAboveUsd: num("TAKE_ABOVE_USD", 20),
  dailyUsd: num("DAILY_USD", 5000),
};
const TICK = num("TICK_S", 30) * 1000;

const RH = { id: 4663, rpc: process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com", usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", kyber: "robinhood" };
const ARC_HOSTS = process.env.ARC_RPC_URL ? [process.env.ARC_RPC_URL] : ["https://rpc.mainnet.arc.io", "https://arc.gateway.tenderly.co", "https://arc.drpc.org"];
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const arcChain = { id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: ARC_HOSTS } }, contracts: { multicall3: { address: MC3 } } };
const rhChain = { id: RH.id, name: "Robinhood Chain", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RH.rpc] } }, contracts: { multicall3: { address: MC3 } } };
const tr = (hosts) => fallback(hosts.map((h) => http(h, { retryCount: 3, retryDelay: 800 })));
const arc = createPublicClient({ chain: arcChain, batch: { multicall: true }, transport: tr(ARC_HOSTS) });
const rh = createPublicClient({ chain: rhChain, batch: { multicall: true }, transport: tr([RH.rpc]) });
const arcW = createWalletClient({ account: acct, chain: arcChain, transport: tr(ARC_HOSTS) });
const rhW = createWalletClient({ account: acct, chain: rhChain, transport: tr([RH.rpc]) });

const exAbi = parseAbi([
  "function orderCount() view returns (uint256)",
  "function orders(uint256) view returns (address user, address token, bool buy, bool done, uint64 placedAt, uint128 escrow, uint128 owed, uint128 fee)",
  "function usdcHeld() view returns (uint256)", "function usdcOwed() view returns (uint256)", "function freeUsdc() view returns (uint256)",
  "function tokenHeld(address) view returns (uint256)", "function tokenOwed(address) view returns (uint256)", "function freeTokens(address) view returns (uint256)",
  "function listedToken(address) view returns (bool)", "function operator() view returns (address)", "function operatorLimitAvailable() view returns (uint256)",
  "function settle(uint256)", "function take(uint256)", "function redeem(address token, uint256 amount) payable",
]);
const oracleAbi = parseAbi(["function priceOf(address) view returns (uint256 price, uint256 updatedAt, bool fresh)"]);
const vaultAbi = parseAbi([
  "function tokenCfg(address) view returns (bool listed, bool paused, uint256 minDeposit)",
  "function quoteDeposit(address token, uint256 amount, address to) view returns (uint256)",
  "function deposit(address token, uint256 amount, address to) payable returns (bytes32)",
]);
const hubAbi = parseAbi(["function quoteRedeemTo(address token, uint256 amount, address to) view returns (uint256)"]);
const tokAbi = parseAbi(["function hub() view returns (address)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"]);

const EX = app.express && getAddress(app.express);
const VAULT = getAddress(app.reserves.robinhood.vault);
const assets = Object.entries(app.assets).filter(([, a]) => (a.source ?? "robinhood") === "robinhood").map(([symbol, a]) => ({ symbol, token: getAddress(a.token), underlying: getAddress(a.underlying) }));
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

// No state file (first run, or lost): every unminted amount in the vault is assumed to be the bot's own, so
// it is never bought a second time (at worst a waiting order waits for someone else's mint to land).
const loadState = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { scanned: 0, pending: [], deposits: [], spent: [], bridge: null, seed: true });
const saveState = (s) => { if (!dry) writeFileSync(STATE, JSON.stringify(s, null, 1)); };

// ---------------------------------------------------------------- snapshot
async function snapshot(st) {
  const now = Date.now();
  const n = Number(await arc.readContract({ address: EX, abi: exAbi, functionName: "orderCount" }));
  for (let i = st.scanned; i < n; i++) st.pending.push(i);
  st.scanned = n;
  const ords = await Promise.all(st.pending.map((id) => arc.readContract({ address: EX, abi: exAbi, functionName: "orders", args: [BigInt(id)] }).then((o) => ({ id, o }))));
  const open = ords.filter(({ o }) => !o[3]);
  st.pending = open.map(({ id }) => id);
  const [usdcBal, usdcHeld, usdcOwed, freeUsdc, dayLeft] = await Promise.all([
    arc.readContract({ address: app.usdc, abi: erc20Abi, functionName: "balanceOf", args: [EX] }),
    arc.readContract({ address: EX, abi: exAbi, functionName: "usdcHeld" }),
    arc.readContract({ address: EX, abi: exAbi, functionName: "usdcOwed" }),
    arc.readContract({ address: EX, abi: exAbi, functionName: "freeUsdc" }),
    arc.readContract({ address: EX, abi: exAbi, functionName: "operatorLimitAvailable" }),
  ]);
  st.spent = st.spent.filter((x) => now - x.at < 86_400_000);
  const tokens = await Promise.all(assets.map(async (a) => {
    const [bal, held, owed, free, pr, dec, supply, reserve, homeBal, tc] = await Promise.all([
      arc.readContract({ address: a.token, abi: erc20Abi, functionName: "balanceOf", args: [EX] }),
      arc.readContract({ address: EX, abi: exAbi, functionName: "tokenHeld", args: [a.token] }),
      arc.readContract({ address: EX, abi: exAbi, functionName: "tokenOwed", args: [a.token] }),
      arc.readContract({ address: EX, abi: exAbi, functionName: "freeTokens", args: [a.token] }),
      arc.readContract({ address: app.oracle, abi: oracleAbi, functionName: "priceOf", args: [a.token] }),
      arc.readContract({ address: a.token, abi: tokAbi, functionName: "decimals" }),
      arc.readContract({ address: a.token, abi: tokAbi, functionName: "totalSupply" }),
      rh.readContract({ address: a.underlying, abi: erc20Abi, functionName: "balanceOf", args: [VAULT] }),
      rh.readContract({ address: a.underlying, abi: erc20Abi, functionName: "balanceOf", args: [acct.address] }),
      rh.readContract({ address: VAULT, abi: vaultAbi, functionName: "tokenCfg", args: [a.underlying] }),
    ]);
    // In flight = this bot's deposits not yet minted on Arc. Records never expire by age (a mint can stall
    // for hours in CCIP: hub mint limit, relay float); they're retired oldest-first only once the vault's
    // unminted amount (reserve - Arc supply) has fallen below them, i.e. they landed.
    const gap = reserve > supply ? reserve - supply : 0n;
    if (st.seed && gap > 0n) st.deposits.push({ token: a.token, amount: gap.toString(), at: now, tx: "seed" });
    let mine = st.deposits.filter((d) => d.token === a.token).reduce((s, d) => s + BigInt(d.amount), 0n);
    while (mine > gap) {
      const i = st.deposits.findIndex((d) => d.token === a.token);
      const d = st.deposits[i], amt = BigInt(d.amount), cut = mine - gap < amt ? mine - gap : amt;
      if (cut === amt) st.deposits.splice(i, 1); else d.amount = (amt - cut).toString();
      mine -= cut;
    }
    const old = st.deposits.find((d) => d.token === a.token && now - d.at > 2 * 3600_000);
    if (old) log(`STUCK: ${a.symbol} deposit ${old.tx} (${old.amount}) not minted on Arc after ${Math.round((now - old.at) / 3600_000)} h: check CCIP (hub mint limit, relay float) and re-execute it; not re-buying`);
    return { ...a, decimals: Number(dec), priceUsd: Number(pr[0]) / 1e8, fresh: pr[2], bal, held, owed, free, inflight: mine, homeBal, minDeposit: tc[2] };
  }));
  const pending = open.map(({ id, o }) => {
    const t = tokens.find((x) => x.token === getAddress(o[1]));
    const fillable = o[2] ? !!t && t.bal - t.held >= o[6] : usdcBal - usdcHeld >= o[6] + o[7];
    return { id, buy: o[2], token: o[1], owed: o[6], fee: o[7], fillable };
  });
  const [usdgRh, ethRh, usdcArc] = await Promise.all([
    rh.readContract({ address: RH.usdg, abi: erc20Abi, functionName: "balanceOf", args: [acct.address] }),
    rh.getBalance({ address: acct.address }),
    arc.readContract({ address: app.usdc, abi: erc20Abi, functionName: "balanceOf", args: [acct.address] }),
  ]);
  st.seed = false;
  const spentUsd = st.spent.reduce((s, x) => s + x.usd, 0);
  return {
    tokens,
    express: { usdcBal, usdcHeld, usdcOwed, freeUsdc, pending },
    bot: { usdgRh, ethRh, usdcArc, bridging: await bridgeBusy(st), ethLow: ethRh < 300_000_000_000_000n }, // < 0.0003 ETH: a deposit's CCIP fee + gas
    cfg: { ...cfg, dailyLeftUsd: Math.min(cfg.dailyUsd - spentUsd, Number(dayLeft) / 1e6) },
  };
}

async function bridgeBusy(st) {
  if (!st.bridge) return false;
  if (Date.now() - st.bridge.at > 45 * 60_000) { log(`bridge ${st.bridge.tx} still not done after 45 min: check https://scan.li.fi/tx/${st.bridge.tx}`); st.bridge = null; return false; }
  const r = await fetch(`https://li.quest/v1/status?txHash=${st.bridge.tx}`).then((x) => x.json()).catch(() => null);
  if (r?.status === "DONE" || r?.status === "FAILED") { log(`bridge ${st.bridge.dir} ${r.status} ${r.substatus ?? ""}`); st.bridge = null; return false; }
  return true;
}

// ---------------------------------------------------------------- sending
async function send(w, c, tx, what) {
  const h = await w.sendTransaction(tx);
  const rc = await c.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  if (rc.status !== "success") throw new Error(`${what} reverted: ${h}`);
  log(`${what}: ${h}`);
  return rc;
}
// Exact approvals only, and only to spenders pinned here (never an address an API response names alone).
const KYBER_ROUTER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"); // MetaAggregationRouterV2
const LIFI = { 5042: getAddress("0xA4072583658Fae592A3506A42431cb6316a8d40b"), [RH.id]: getAddress("0xB477751B76CF82d00a686A1232f5fCD772414Af3") };
async function approve(w, c, token, spender, amount) {
  const a = await c.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [acct.address, spender] });
  if (a >= amount) return;
  const h = await w.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] });
  await c.waitForTransactionReceipt({ hash: h });
}

/** `minOut`: the least acceptable output in raw units, from the ON-CHAIN price (never the route's own valuation). */
async function kyberSwap(tokenIn, tokenOut, amountIn, minOut, what) {
  const base = `https://aggregator-api.kyberswap.com/${RH.kyber}/api/v1`;
  const r = await fetch(`${base}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: { "x-client-id": "unipad" } }).then((x) => x.json());
  const sum = r?.data?.routeSummary;
  if (!sum) throw new Error(`${what}: no route (${r?.message ?? "?"})`);
  if (!(minOut > 0n) || BigInt(sum.amountOut) < minOut) throw new Error(`${what}: route gives ${sum.amountOut}, under ${minOut} (1.5% off the on-chain price): skipped`);
  const b = await fetch(`${base}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" }, body: JSON.stringify({ routeSummary: sum, sender: acct.address, recipient: acct.address, slippageTolerance: 50 }) }).then((x) => x.json());
  if (!b?.data?.data) throw new Error(`${what}: build failed (${b?.message ?? "?"})`);
  if (getAddress(b.data.routerAddress) !== KYBER_ROUTER) throw new Error(`${what}: unexpected router ${b.data.routerAddress}: skipped`);
  if (b.data.amountOut !== undefined && BigInt(b.data.amountOut) < minOut) throw new Error(`${what}: built route gives ${b.data.amountOut} < ${minOut}: skipped`);
  await approve(rhW, rh, tokenIn, KYBER_ROUTER, amountIn);
  await send(rhW, rh, { to: KYBER_ROUTER, data: b.data.data, value: BigInt(b.data.transactionValue ?? 0) }, what);
}

async function depositHome(st, t, amount) {
  if (amount < t.minDeposit) return log(`deposit ${t.symbol}: ${amount} below the vault minimum ${t.minDeposit}`);
  await approve(rhW, rh, t.underlying, VAULT, amount);
  const fee = await rh.readContract({ address: VAULT, abi: vaultAbi, functionName: "quoteDeposit", args: [t.underlying, amount, EX] });
  const { request } = await rh.simulateContract({ account: acct, address: VAULT, abi: vaultAbi, functionName: "deposit", args: [t.underlying, amount, EX], value: (fee * 12n) / 10n });
  const h = await rhW.writeContract(request);
  // recorded before the receipt: a timeout here must not read as "nothing in flight" (a reverted one is
  // retired by the reserve-supply check)
  st.deposits.push({ token: t.token, amount: amount.toString(), at: Date.now(), tx: h });
  saveState(st);
  const rc = await rh.waitForTransactionReceipt({ hash: h, timeout: 300_000 });
  if (rc.status !== "success") throw new Error(`deposit ${t.symbol} reverted: ${h}`);
  log(`deposited ${amount} ${t.symbol} for the Express (mint on Arc in ~40 min): ${h}`);
}

async function lifi(st, dir, fromChain, toChain, fromToken, toToken, amount, toAddress) {
  const q = await fetch(`https://li.quest/v1/quote?fromChain=${fromChain}&toChain=${toChain}&fromToken=${fromToken}&toToken=${toToken}&fromAmount=${amount}&fromAddress=${acct.address}&toAddress=${toAddress}&slippage=0.005`).then((x) => x.json());
  if (!q?.transactionRequest) throw new Error(`bridge ${dir}: no route (${q?.message ?? "?"})`);
  if (BigInt(q.estimate.toAmountMin) < (amount * 98n) / 100n) throw new Error(`bridge ${dir}: gets ${q.estimate.toAmountMin} for ${amount} (over 2% off): skipped`);
  const pin = LIFI[fromChain];
  const t = q.transactionRequest;
  if (getAddress(t.to) !== pin || (q.estimate.approvalAddress && getAddress(q.estimate.approvalAddress) !== pin)) throw new Error(`bridge ${dir}: unexpected LI.FI contract ${t.to}: skipped`);
  if (getAddress(q.action.toAddress) !== getAddress(toAddress) || Number(q.action.toChainId) !== toChain || getAddress(q.action.toToken.address) !== getAddress(toToken)) throw new Error(`bridge ${dir}: the route's destination doesn't match: skipped`);
  const [w, c] = fromChain === 5042 ? [arcW, arc] : [rhW, rh];
  await approve(w, c, fromToken, pin, amount);
  const rc = await send(w, c, { to: t.to, data: t.data, value: BigInt(t.value ?? 0), gas: t.gasLimit ? BigInt(t.gasLimit) : undefined }, `bridge ${dir} ${Number(amount) / 1e6} via ${q.tool}`);
  st.bridge = { dir, tx: rc.transactionHash, at: Date.now() };
}

async function run(st, snap, a) {
  const t = a.symbol && snap.tokens.find((x) => x.symbol === a.symbol);
  switch (a.kind) {
    case "settle": {
      const { request } = await arc.simulateContract({ account: acct, address: EX, abi: exAbi, functionName: "settle", args: [BigInt(a.id)] });
      const h = await arcW.writeContract(request);
      await arc.waitForTransactionReceipt({ hash: h });
      return log(`filled order ${a.id}: ${h}`);
    }
    case "buyHome": {
      const minOut = (BigInt(Math.floor((Number(a.usdgIn) / 1e6 / t.priceUsd) * 0.985 * 1e8)) * 10n ** BigInt(t.decimals)) / 100_000_000n;
      await kyberSwap(RH.usdg, t.underlying, a.usdgIn, minOut, `buy $${(Number(a.usdgIn) / 1e6).toFixed(2)} of real ${t.symbol}`);
      st.spent.push({ at: Date.now(), usd: Number(a.usdgIn) / 1e6 });
      const after = await rh.readContract({ address: t.underlying, abi: erc20Abi, functionName: "balanceOf", args: [acct.address] });
      return depositHome(st, t, after); // every real token in this wallet is the Express's to deposit
    }
    case "deposit": return depositHome(st, t, a.amount);
    case "sellHome": {
      if (!t.fresh || !(t.priceUsd > 0)) return log(`sell ${t.symbol}: no on-chain price: not selling`);
      const minOut = BigInt(Math.floor((Number(a.amount) / 10 ** t.decimals) * t.priceUsd * 0.985 * 1e6));
      return kyberSwap(t.underlying, RH.usdg, a.amount, minOut, `sell ${a.amount} real ${t.symbol}`);
    }
    case "sendArcUsdc": {
      const h = await arcW.writeContract({ address: app.usdc, abi: erc20Abi, functionName: "transfer", args: [EX, a.usdc] });
      await arc.waitForTransactionReceipt({ hash: h });
      return log(`sent ${Number(a.usdc) / 1e6} USDC from the bot's Arc wallet to the Express for waiting sells: ${h}`);
    }
    case "bridgeHome": return lifi(st, "home (retry)", 5042, RH.id, app.usdc, RH.usdg, a.usdc, acct.address);
    case "takeAndBridgeHome": {
      const { request } = await arc.simulateContract({ account: acct, address: EX, abi: exAbi, functionName: "take", args: [a.usdc] });
      await arcW.writeContract(request).then((h) => arc.waitForTransactionReceipt({ hash: h }));
      log(`took ${Number(a.usdc) / 1e6} USDC (buyers' payments) from the Express`);
      // keep a little Arc USDC for gas; the rest pays for real purchases on Robinhood
      const keep = 2_000_000n;
      const amt = a.usdc > keep ? a.usdc - keep : 0n;
      if (amt > 0n) return lifi(st, "home", 5042, RH.id, app.usdc, RH.usdg, amt, acct.address);
      return;
    }
    case "bridgeToArc": return lifi(st, "to the Express", RH.id, 5042, RH.usdg, app.usdc, a.usdg, EX);
    case "redeem": {
      const tk = snap.tokens.find((x) => x.symbol === a.symbol);
      const hub = await arc.readContract({ address: tk.token, abi: tokAbi, functionName: "hub" });
      const fee = await arc.readContract({ address: hub, abi: hubAbi, functionName: "quoteRedeemTo", args: [tk.token, a.amount, acct.address] });
      const { request } = await arc.simulateContract({ account: acct, address: EX, abi: exAbi, functionName: "redeem", args: [tk.token, a.amount], value: (fee * 11n) / 10n });
      await arcW.writeContract(request).then((h) => arc.waitForTransactionReceipt({ hash: h }));
      return log(`redeemed ${a.amount} ${a.symbol} home to sell (released on Robinhood in ~30 min)`);
    }
    case "short": return log(`SHORT: ${a.symbol} needs $${a.needUsd.toFixed(2)}: ${a.reason === "eth" ? `the bot ${acct.address} needs ETH on Robinhood Chain (CCIP deposit fee + gas)` : a.reason === "daily limit" ? "the bot's daily limit is used up (DAILY_USD / the Express operator limit)" : `fund the bot ${acct.address} with USDG on Robinhood Chain`}`);
  }
}

async function tick() {
  const st = loadState();
  const snap = await snapshot(st);
  const plan = planTick(snap);
  if (plan.length) log(`plan: ${plan.map((a) => a.kind + (a.symbol ? ` ${a.symbol}` : a.id !== undefined ? ` #${a.id}` : "")).join(", ")}`);
  for (const a of plan) {
    if (dry) continue;
    try { await run(st, snap, a); } catch (e) { log(`${a.kind}${a.symbol ? " " + a.symbol : ""} failed: ${e.shortMessage || e.message}`); }
    saveState(st);
  }
  saveState(st);
  return { snap, plan };
}

if (!EX) throw new Error("no express in the deployment file");
if (!(await arc.getCode({ address: EX }))) {
  log(`the Express ${EX} isn't deployed yet: deploy it from /owner (steps 9-10), then start this bot`);
  if (!dry) process.exit(0);
} else {
  const opr = await arc.readContract({ address: EX, abi: exAbi, functionName: "operator" });
  if (getAddress(opr) !== acct.address) throw new Error(`${acct.address} is not the Express operator (${opr})`);
  log(`Express bot for ${EX}: operator ${acct.address}, ${assets.length} Uni stocks, buffer ${JSON.stringify(cfg.bufferUsd)}${dry ? " (dry run)" : ""}`);
  for (;;) {
    await tick().catch((e) => log("tick failed:", e.shortMessage || e.message));
    if (once) break;
    await new Promise((r) => setTimeout(r, TICK));
  }
}
