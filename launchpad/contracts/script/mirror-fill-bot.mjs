// The fill bot for MirrorExpress v3 ("escrow + bot, fee-insured"): a buyer signs ONE buy on Arc; when the
// Express has no stock it waits in escrow at the fill fee. Per waiting buy, oldest first:
//   draw (principal + the route-cost share of its fee, under the daily limit and insurance cover)
//   -> LI.FI Arc USDC -> Robinhood USDG -> KyberSwap USDG -> the real stock
//   -> vault.deposit(stock, to = the Express) -> fast voucher -> Express.fastMint(..., settleId = the order)
// The buyer gets the Uni token about a minute after the bridge lands. If a step can't finish, the bot
// stops on that order: its buyer cancels after the timeout and is refunded in full from insurance.
// What a fill leaves over (USDG, or Arc USDC) goes back to insurance. It never touches another order.
//
//   node script/mirror-fill-bot.mjs [--once] [--dry]
// env: MIRROR_APP_FILE (default web/lib/generated/mirrors-mainnet.json), OPERATOR_KEY_FILE (default
//      .secrets/mirrors-operator.key), STATE_FILE (default ops/mirrors-mainnet-2026-10-27/fill-state.json),
//      VOUCHER_URL (default https://unipad.club/api/mirror/fast-voucher), TICK_S (15), SWEEP_USD (20),
//      ARC_RPC_URL / RH_RPC_URL (one host each, e.g. forks)
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, fallback, http, getAddress, parseAbi, parseEventLogs, erc20Abi } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

const once = process.argv.includes("--once");
const dry = process.argv.includes("--dry");
const app = JSON.parse(readFileSync(process.env.MIRROR_APP_FILE || path.join(web, "lib/generated/mirrors-mainnet.json"), "utf8"));
const STATE = process.env.STATE_FILE || path.join(contracts, "ops/mirrors-mainnet-2026-10-27/fill-state.json");
const key = readFileSync(process.env.OPERATOR_KEY_FILE || path.join(contracts, ".secrets/mirrors-operator.key"), "utf8").match(/(0x[0-9a-fA-F]{64})/)[1];
const acct = privateKeyToAccount(key);
const num = (k, d) => (process.env[k] ? Number(process.env[k]) : d);
const TICK = num("TICK_S", 15) * 1000;
const SWEEP = BigInt(Math.round(num("SWEEP_USD", 20) * 1e6));
const VOUCHER_URL = process.env.VOUCHER_URL || "https://unipad.club/api/mirror/fast-voucher";

const RH = { id: 4663, rpc: process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com", usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", kyber: "robinhood" };
const ARC_HOSTS = process.env.ARC_RPC_URL ? [process.env.ARC_RPC_URL] : ["https://arc.drpc.org", "https://rpc.mainnet.arc.io", "https://arc.gateway.tenderly.co"];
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
  "function orders(uint256) view returns (address user, address token, bool buy, bool done, uint64 placedAt, uint64 deadline, uint128 escrow, uint128 owed, uint128 fee, uint128 drawn)",
  "function timeout() view returns (uint32)", "function operator() view returns (address)", "function fillFeeBps() view returns (uint16)",
  "function drawRoom() view returns (uint256)", "function operatorLimitAvailable() view returns (uint256)", "function freeTokens(address) view returns (uint256)",
  "function tokenHeld(address) view returns (uint256)", "function lateOwed(address) view returns (uint256)",
  "function redeem(address token, uint256 amount) payable",
  "function draw(uint256)", "function settle(uint256)", "function fundInsurance(uint256)",
  "function fastMint(address token, uint256 amount, uint64 depositId, uint64 deadline, bytes sig, uint256 settleId)",
]);
const vaultAbi = parseAbi([
  "function tokenCfg(address) view returns (bool listed, bool paused, uint256 minDeposit)",
  "function quoteDeposit(address token, uint256 amount, address to) view returns (uint256)",
  "function deposit(address token, uint256 amount, address to) payable returns (bytes32)",
  "event Deposited(address indexed token, address indexed from, address indexed to, uint256 amount, uint64 depositId, bytes32 messageId)",
]);
const hubAbi = parseAbi(["function fastFeeBps() view returns (uint16)", "function fastFeeTo() view returns (address)", "function quoteRedeemTo(address token, uint256 amount, address to) view returns (uint256)"]);
const tokAbi = parseAbi(["function hub() view returns (address)", "function decimals() view returns (uint8)"]);

const EX = (process.env.EXPRESS || app.expressV3 || app.express) && getAddress(process.env.EXPRESS || app.expressV3 || app.express); // v3 is the one with bot fills
const VAULT = getAddress(app.reserves.robinhood.vault);
const assets = Object.entries(app.assets).filter(([, a]) => (a.source ?? "robinhood") === "robinhood").map(([symbol, a]) => ({ symbol, token: getAddress(a.token), underlying: getAddress(a.underlying) }));
const bySym = (t) => assets.find((a) => a.token === getAddress(t));
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const MIN_WINDOW_S = 30 * 60 + 120; // the Express refuses a draw within 30 min of the timeout; 2 min of slack
const ETH_LOW = 300_000_000_000_000n; // < 0.0003 ETH on Robinhood: a deposit's CCIP fee + gas
const ARC_GAS_KEEP = 200_000n; // $0.20 of the draw stays on Arc for this order's own gas (Arc gas is USDC)

// state.job: the ONE order in flight { id, stage, drawn, usdgBefore, bridgeTx, stockBefore, depositTx }.
// Stages: drawn -> bridging -> bridged -> bought -> deposited -> (done). One at a time keeps every
// balance difference attributable to its order.
const loadState = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { scanned: 0, open: [], job: null, failed: [] });
const saveState = (s) => { if (!dry) writeFileSync(STATE, JSON.stringify(s, null, 1)); };

async function send(w, c, tx, what) {
  const h = await w.sendTransaction(tx);
  const rc = await c.waitForTransactionReceipt({ hash: h, timeout: 300_000 });
  if (rc.status !== "success") throw new Error(`${what} reverted: ${h}`);
  log(`${what}: ${h}`);
  return rc;
}
async function call(w, c, address, abi, functionName, args, what, value) {
  const { request } = await c.simulateContract({ account: acct, address, abi, functionName, args, value });
  const h = await w.writeContract(request);
  const rc = await c.waitForTransactionReceipt({ hash: h, timeout: 300_000 });
  if (rc.status !== "success") throw new Error(`${what} reverted: ${h}`);
  log(`${what}: ${h}`);
  return rc;
}
const bal = (c, token, who = acct.address) => c.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });

// Exact approvals only, and only to spenders pinned here (never an address an API response names alone).
const KYBER_ROUTER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"); // MetaAggregationRouterV2
const LIFI = { 5042: getAddress("0xA4072583658Fae592A3506A42431cb6316a8d40b"), [RH.id]: getAddress("0xB477751B76CF82d00a686A1232f5fCD772414Af3") };
async function approve(w, c, token, spender, amount) {
  const a = await c.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [acct.address, spender] });
  if (a >= amount) return;
  const h = await w.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] });
  await c.waitForTransactionReceipt({ hash: h });
}

async function lifi(fromChain, toChain, fromToken, toToken, amount, toAddress, what) {
  const q = await fetch(`https://li.quest/v1/quote?fromChain=${fromChain}&toChain=${toChain}&fromToken=${fromToken}&toToken=${toToken}&fromAmount=${amount}&fromAddress=${acct.address}&toAddress=${toAddress}&slippage=0.005`).then((x) => x.json());
  if (!q?.transactionRequest) throw new Error(`${what}: no route (${q?.message ?? "?"})`);
  if (BigInt(q.estimate.toAmountMin) < (amount * 98n) / 100n) throw new Error(`${what}: gets ${q.estimate.toAmountMin} for ${amount} (over 2% off)`);
  const pin = LIFI[fromChain];
  const t = q.transactionRequest;
  if (getAddress(t.to) !== pin || (q.estimate.approvalAddress && getAddress(q.estimate.approvalAddress) !== pin)) throw new Error(`${what}: unexpected LI.FI contract ${t.to}`);
  if (getAddress(q.action.toAddress) !== getAddress(toAddress) || Number(q.action.toChainId) !== toChain || getAddress(q.action.toToken.address) !== getAddress(toToken)) throw new Error(`${what}: the route's destination doesn't match`);
  const [w, c] = fromChain === 5042 ? [arcW, arc] : [rhW, rh];
  await approve(w, c, fromToken, pin, amount);
  const rc = await send(w, c, { to: t.to, data: t.data, value: BigInt(t.value ?? 0), gas: t.gasLimit ? BigInt(t.gasLimit) : undefined }, `${what} ${Number(amount) / 1e6} via ${q.tool}`);
  return rc.transactionHash;
}
async function lifiStatus(tx) {
  const r = await fetch(`https://li.quest/v1/status?txHash=${tx}`).then((x) => x.json()).catch(() => null);
  return r?.status ?? "PENDING"; // DONE | FAILED | PENDING | NOT_FOUND
}

/** `minOut`: the least acceptable output in raw units (from the order, never the route's own valuation). */
async function kyber(tokenIn, tokenOut, amountIn, minOut, what) {
  const base = `https://aggregator-api.kyberswap.com/${RH.kyber}/api/v1`;
  const r = await fetch(`${base}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: { "x-client-id": "unipad" } }).then((x) => x.json());
  const sum = r?.data?.routeSummary;
  if (!sum) throw new Error(`${what}: no route (${r?.message ?? "?"})`);
  if (BigInt(sum.amountOut) < minOut) throw new Error(`${what}: route gives ${sum.amountOut}, under ${minOut}`);
  const b = await fetch(`${base}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" }, body: JSON.stringify({ routeSummary: sum, sender: acct.address, recipient: acct.address, slippageTolerance: 30 }) }).then((x) => x.json());
  if (!b?.data?.data) throw new Error(`${what}: build failed (${b?.message ?? "?"})`);
  if (getAddress(b.data.routerAddress) !== KYBER_ROUTER) throw new Error(`${what}: unexpected router ${b.data.routerAddress}`);
  await approve(rhW, rh, tokenIn, KYBER_ROUTER, amountIn);
  await send(rhW, rh, { to: KYBER_ROUTER, data: b.data.data, value: BigInt(b.data.transactionValue ?? 0) }, what);
}

/** Real stock to deposit so the Express receives `owed` after the hub's fast-mint fee (rounded up). */
async function grossFor(token, owed) {
  const hub = await arc.readContract({ address: token, abi: tokAbi, functionName: "hub" });
  const [bps, to] = await Promise.all([arc.readContract({ address: hub, abi: hubAbi, functionName: "fastFeeBps" }), arc.readContract({ address: hub, abi: hubAbi, functionName: "fastFeeTo" })]);
  const f = /^0x0{40}$/i.test(to) ? 0n : BigInt(bps);
  return (owed * 10_000n + (10_000n - f) - 1n) / (10_000n - f) + 1n; // +1 wei for the hub's floor division
}

// ---------------------------------------------------------------- one order, step by step
async function step(st) {
  const j = st.job;
  const o = await arc.readContract({ address: EX, abi: exAbi, functionName: "orders", args: [BigInt(j.id)] });
  const [, token, , done, , deadline, , owed, , drawn] = o;
  const a = bySym(token);
  if (done) { log(`order ${j.id} closed (filled or cancelled)`); return finish(st); }
  if (drawn === 0n && j.stage !== "new") { log(`order ${j.id} was repaid: dropping it`); return finish(st); }

  switch (j.stage) {
    case "new": {
      if (Date.now() / 1000 + MIN_WINDOW_S > Number(deadline)) { log(`order ${j.id}: too close to its timeout to draw: its buyer will cancel`); return giveUp(st, "late"); }
      // stock already here (e.g. a late fill's leftovers): settle straight away, nothing to buy
      const [free] = await Promise.all([arc.readContract({ address: EX, abi: exAbi, functionName: "freeTokens", args: [token] })]);
      if (free >= owed) { await call(arcW, arc, EX, exAbi, "settle", [BigInt(j.id)], `filled order ${j.id} from stock`); return finish(st); }
      if (await rh.getBalance({ address: acct.address }) < ETH_LOW) { log(`HOLD: the bot ${acct.address} needs ETH on Robinhood Chain (CCIP deposit fee + gas)`); return; }
      j.usdgBefore = (await bal(rh, RH.usdg)).toString();
      j.arcBefore = (await bal(arc, app.usdc)).toString();
      await call(arcW, arc, EX, exAbi, "draw", [BigInt(j.id)], `drew order ${j.id} (${a?.symbol})`);
      j.stage = "drawn";
      return saveState(st);
    }
    case "drawn": {
      const amt = BigInt(drawn) - ARC_GAS_KEEP;
      j.bridgeTx = await lifi(5042, RH.id, app.usdc, RH.usdg, amt, acct.address, `order ${j.id}: bridge to Robinhood`);
      j.stage = "bridging";
      j.bridgeAt = Date.now();
      return saveState(st);
    }
    case "bridging": {
      const s = await lifiStatus(j.bridgeTx);
      if (s === "FAILED") return giveUp(st, `bridge failed ${j.bridgeTx}`);
      if (s !== "DONE") {
        if (Date.now() - j.bridgeAt > 45 * 60_000) log(`order ${j.id}: bridge ${j.bridgeTx} not done after 45 min: https://scan.li.fi/tx/${j.bridgeTx}`);
        return;
      }
      j.stage = "bridged";
      return saveState(st);
    }
    case "bridged": {
      const got = (await bal(rh, RH.usdg)) - BigInt(j.usdgBefore);
      if (got <= 0n) return giveUp(st, "bridge delivered nothing");
      const need = await grossFor(token, owed);
      j.stockBefore = (await bal(rh, a.underlying)).toString();
      j.need = need.toString();
      await kyber(RH.usdg, a.underlying, got, need, `order ${j.id}: buy real ${a.symbol}`);
      j.stage = "bought";
      return saveState(st);
    }
    case "bought": {
      const stock = (await bal(rh, a.underlying)) - BigInt(j.stockBefore);
      await approve(rhW, rh, a.underlying, VAULT, stock);
      const fee = await rh.readContract({ address: VAULT, abi: vaultAbi, functionName: "quoteDeposit", args: [a.underlying, stock, EX] });
      const rc = await call(rhW, rh, VAULT, vaultAbi, "deposit", [a.underlying, stock, EX], `order ${j.id}: locked ${stock} real ${a.symbol} for the Express`, (fee * 12n) / 10n);
      const ev = parseEventLogs({ abi: vaultAbi, logs: rc.logs, eventName: "Deposited" })[0];
      j.depositTx = rc.transactionHash;
      j.depositId = ev.args.depositId.toString();
      j.stage = "deposited";
      return saveState(st);
    }
    case "deposited": {
      const r = await fetch(VOUCHER_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txHash: j.depositTx }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) { log(`order ${j.id}: voucher not ready (${body.error ?? r.status}); the CCIP mint lands in ~40 min either way`); return landedByCcip(st, token, owed); }
      const v = body.vouchers.find((x) => getAddress(x.to) === EX && x.depositId === j.depositId);
      if (!v) return giveUp(st, "no voucher for the deposit");
      await call(arcW, arc, EX, exAbi, "fastMint", [token, BigInt(v.amount), BigInt(v.depositId), BigInt(v.deadline), v.sig, BigInt(j.id)], `order ${j.id}: delivered ${a.symbol} to its buyer`);
      return finish(st);
    }
  }
}

/** Voucher refused (cap reached, signer off): the CCIP mint lands at the Express; settle once it does. */
async function landedByCcip(st, token, owed) {
  const [b, held] = await Promise.all([bal(arc, token, EX), arc.readContract({ address: EX, abi: exAbi, functionName: "tokenHeld", args: [token] })]);
  if (b >= held + owed) { await call(arcW, arc, EX, exAbi, "settle", [BigInt(st.job.id)], `order ${st.job.id}: filled from the CCIP mint`); finish(st); }
}

function finish(st) {
  st.job = null;
  saveState(st);
}
function giveUp(st, why) {
  log(`order ${st.job.id}: STOPPED (${why}): its buyer is refunded in full from insurance after the timeout`);
  st.failed.push({ id: st.job.id, why, at: Date.now(), job: st.job });
  finish(st);
}

/** Stock that landed after its order was refunded is insurance's: redeemed home, sold, swept back in. */
async function lateStock() {
  for (const a of assets) {
    const late = await arc.readContract({ address: EX, abi: exAbi, functionName: "lateOwed", args: [a.token] });
    if (late === 0n) continue;
    const hub = await arc.readContract({ address: a.token, abi: tokAbi, functionName: "hub" });
    const fee = await arc.readContract({ address: hub, abi: hubAbi, functionName: "quoteRedeemTo", args: [a.token, late, acct.address] }).catch(() => null);
    if (fee === null) continue;
    // reverts until CCIP confirms the fast mint (~40 min) or while the stock hasn't landed: tried again next tick
    await call(arcW, arc, EX, exAbi, "redeem", [a.token, late], `late ${a.symbol} home to sell for insurance`, (fee * 11n) / 10n).catch((e) => log(`late ${a.symbol}: not yet (${e.shortMessage || e.message})`));
  }
  // real stock in the bot's Robinhood wallet with no order in flight: a late redeem's release, sold for USDG
  for (const a of assets) {
    const b = await bal(rh, a.underlying);
    if (b === 0n) continue;
    const p = await arc.readContract({ address: app.oracle, abi: parseAbi(["function priceOf(address) view returns (uint256, uint256, bool)"]), functionName: "priceOf", args: [a.token] });
    if (!p[2]) continue; // never sold without a fresh price
    const dec = await rh.readContract({ address: a.underlying, abi: tokAbi, functionName: "decimals" });
    const minOut = (b * p[0] * 985n) / (10n ** BigInt(dec) * 100n * 1000n); // USD 1e8 -> USDG 1e6, 1.5% off
    await kyber(a.underlying, RH.usdg, b, minOut, `sell late ${a.symbol} for insurance`).catch((e) => log(e.message));
  }
}

/** What fills leave over goes back to insurance: Robinhood USDG bridged straight to the bot on Arc, then in. */
async function sweep(st) {
  if (st.job) return;
  await lateStock();
  let usdg = await bal(rh, RH.usdg);
  // Robinhood gas (CCIP deposit fee + gas) from what fills leave over: $1 of USDG to ETH when low
  if (!st.sweepTx && usdg >= 1_500_000n && (await rh.getBalance({ address: acct.address })) < ETH_LOW * 3n) {
    await kyber(RH.usdg, "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", 1_000_000n, 1n, "$1 of leftovers to ETH for Robinhood gas").catch((e) => log(e.message));
    usdg = await bal(rh, RH.usdg);
  }
  if (usdg >= SWEEP && !st.sweepTx) {
    st.sweepTx = await lifi(RH.id, 5042, RH.usdg, app.usdc, usdg, acct.address, "leftovers back to Arc");
    return saveState(st);
  }
  if (st.sweepTx) {
    const s = await lifiStatus(st.sweepTx);
    if (s !== "DONE" && s !== "FAILED") return;
    st.sweepTx = null;
    saveState(st);
  }
  const arcUsdc = await bal(arc, app.usdc);
  const keep = 2_000_000n; // $2 of gas for the next draws
  if (arcUsdc > keep + SWEEP) {
    const amt = arcUsdc - keep;
    await approve(arcW, arc, app.usdc, EX, amt);
    await call(arcW, arc, EX, exAbi, "fundInsurance", [amt], `${Number(amt) / 1e6} USDC of leftovers into insurance`);
  }
}

async function tick() {
  const st = loadState();
  const n = Number(await arc.readContract({ address: EX, abi: exAbi, functionName: "orderCount" }));
  for (let i = st.scanned; i < n; i++) st.open.push(i);
  st.scanned = n;
  if (!st.job) {
    // oldest waiting buy that nobody drew yet
    const ords = await Promise.all(st.open.map((id) => arc.readContract({ address: EX, abi: exAbi, functionName: "orders", args: [BigInt(id)] }).then((o) => ({ id, o }))));
    st.open = ords.filter(({ o }) => !o[3] && o[2] && o[9] === 0n).map(({ id }) => id);
    const next = st.open.find((id) => !st.failed.some((f) => f.id === id));
    if (next !== undefined) {
      log(`order ${next}: picked up`);
      st.job = { id: next, stage: "new" };
    }
    saveState(st);
  }
  if (dry) return log(`dry: job ${JSON.stringify(st.job)}, ${st.open.length} waiting`);
  if (st.job) await step(st);
  else await sweep(st);
}

if (!EX) throw new Error("no express in the deployment file");
const opr = await arc.readContract({ address: EX, abi: exAbi, functionName: "operator" });
if (getAddress(opr) !== acct.address) throw new Error(`${acct.address} is not the Express operator (${opr})`);
log(`fill bot for ${EX}: operator ${acct.address}, ${assets.length} Uni stocks${dry ? " (dry run)" : ""}`);
for (;;) {
  await tick().catch((e) => log("tick failed:", e.shortMessage || e.message));
  if (once) break;
  await new Promise((r) => setTimeout(r, TICK));
}
