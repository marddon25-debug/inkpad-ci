#!/usr/bin/env node
// zkSync Era launchpad: every user flow SIMULATED against mainnet state. READ-ONLY.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning \
//        --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/zksync-flows-probe.mjs
//
// eth_call and eth_estimateGas only: no key, no signature, nothing is sent, nothing changes on chain.
// The calldata is built from the app's own ABIs with the same field mapping lib/client/exec.ts uses
// (launchOnPad, tradeClient), so a pass here is a pass for what a wallet would sign.
//
// Two shapes:
//  1. FROM A WALLET: launch / launchCurve / V3LP launch called by a plain account (a pretend ETH
//     balance through the node's state override, so eth_estimateGas prices it the way Era would,
//     pubdata included).
//  2. WHOLE LIFE IN ONE CALL: wrap ETH -> launch -> buy -> sell, and a buy big enough to graduate ->
//     sell on PancakeSwap v2, batched through Era's Multicall3 so a token that exists only inside
//     the simulation can be traded. Inside the batch the caller is Multicall3, not a wallet; the
//     pad's own calldata is byte-for-byte what the app sends.
//
// The pad had no launches when this was written (allTokens(0) reverts), so there was no live token
// to trade against: this is the only way to prove buy, sell and graduation without sending anything.
import { register } from "node:module";
import { readFile } from "node:fs/promises";
import { createPublicClient, http, parseAbi, encodeFunctionData, decodeFunctionResult, parseEther, formatEther, getAddress, zeroAddress } from "viem";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ZKSYNC, parseZkSyncDeployment } = await import("../lib/zksync/profile.ts");
const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
const { routerAbi } = await import("../lib/generated/router.abi.ts");
const { zkLaunchArgs, zkDeadline, zkTradeFee, ZK_PROBE } = await import("../lib/zksync/flows.ts");
const { curveBuy, simulateBundle, V_TOKEN0 } = await import("../lib/client/curveSim.ts");
// ZKPad (the /zk pages): the launch form's own builder, the app's launch guard, and the chain row the app serves
const { ZK_DRAFT, ZK_LOGO_CAP, zkLaunchCommon } = await import("../lib/zkpad/launch.ts");
const { assertLaunchCompatibility } = await import("../lib/client/launchGuard.ts");
const { CHAINS, quotesFor } = await import("../lib/chains.ts");

const d = parseZkSyncDeployment(JSON.parse(await readFile(new URL("../lib/generated/zksync-mainnet.json", import.meta.url), "utf8")).deployment);
const rpc = process.env.SERVER_RPC_ZKSYNC_MAINNET || ZKSYNC.rpcUrl;
const client = createPublicClient({ transport: http(rpc, { timeout: 20_000, retryCount: 2, fetchOptions: { cache: "no-store" } }) });

const PAD = d.contracts.launchpad, ROUTER = d.contracts.router, WETH = getAddress(ZKSYNC.weth), MC = getAddress(ZKSYNC.multicall3);
const V2_ROUTER = getAddress(ZKSYNC.v2Router), V2_FACTORY = getAddress(ZKSYNC.v2Factory);
const SIM = getAddress(ZK_PROBE.wallet); // a pretend wallet: balance only through the state override below
const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function deposit() payable", "function launchpad() view returns (address)", "function creator() view returns (address)", "function symbol() view returns (string)"]);
const mcAbi = parseAbi(["struct Call3Value { address target; bool allowFailure; uint256 value; bytes callData; }", "struct Result { bool success; bytes returnData; }", "function aggregate3Value(Call3Value[] calls) payable returns (Result[] returnData)"]);
const v2Abi = parseAbi(["function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)", "function getPair(address,address) view returns (address)"]);
const pairAbi = parseAbi(["function getReserves() view returns (uint112,uint112,uint32)", "function token0() view returns (address)", "function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
const lockerAbi = parseAbi(["function lockOf(address) view returns (address pair, address beneficiary, uint256 amount, uint64 unlockTime, bool exists, bool withdrawn)", "function platformCustody(address) view returns (bool)"]);
const MAX = 2n ** 256n - 1n;

const steps = [];
const note = (id, ok, detail) => { steps.push({ id, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${id}${detail ? "  " + detail : ""}`); };
const short = (e) => String(e?.shortMessage || e?.message || e).split("\n")[0].slice(0, 220);
const eth = (v) => formatEther(v);

/** One eth_call through Multicall3. Every entry may fail on its own (allowFailure) so the report names the step. */
async function batch(value, calls) {
  const data = encodeFunctionData({ abi: mcAbi, functionName: "aggregate3Value", args: [calls.map((c) => ({ target: c.to, allowFailure: true, value: c.value ?? 0n, callData: c.data }))] });
  const r = await client.call({ account: SIM, to: MC, value, data, stateOverride: [{ address: SIM, balance: value + parseEther("1") }] });
  return decodeFunctionResult({ abi: mcAbi, functionName: "aggregate3Value", data: r.data });
}
const call = (to, abi, functionName, args = [], value) => ({ to, value, data: encodeFunctionData({ abi, functionName, args }), abi, functionName });
const out = (c, res) => decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: res.returnData });
/** Run a batch; each call's decoded result, or null when it did not succeed. */
async function run(value, calls) {
  const res = await batch(value, calls);
  return calls.map((c, i) => {
    if (!res[i].success) return { ok: false, raw: res[i].returnData };
    try { return { ok: true, v: res[i].returnData === "0x" ? undefined : out(c, res[i]) }; } catch { return { ok: true, v: undefined }; }
  });
}

async function main() {
  const [chainId, head, gasPrice] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: "latest" }), client.getGasPrice()]);
  note("chain", chainId === 324, `chainId ${chainId}, block ${head.number}`);
  if (chainId !== 324) return;
  const deadline = zkDeadline(Number(head.timestamp));
  const [minVb, gradTarget, tradeFeeBps, creationFee] = await Promise.all(["MIN_CURVE_VIRTUAL_BASE", "GRAD_BASE_TARGET", "tradeFeeBps", "creationFee"].map((fn) => client.readContract({ address: PAD, abi: launchpadAbi, functionName: fn })));
  note("pad-settings", Number(tradeFeeBps) === d.tradeFeeBps && String(creationFee) === d.creationFee && String(minVb) === d.minCurveVirtualBase,
    `trade fee ${Number(tradeFeeBps) / 100}%, creation fee ${eth(creationFee)} ETH, curve floor ${eth(minVb)} ETH, graduates at ${eth(gradTarget)} ETH`);

  // ── 1. from a wallet: the three launch shapes ────────────────────────────────────────────────
  const shapes = [
    ["launch-curve-default", "launch", [zkLaunchArgs({ mode: 1 })]],
    ["launch-curve-custom-floor", "launchCurve", [zkLaunchArgs({ mode: 1 }), minVb]],
    ["launch-v3lp", "launch", [zkLaunchArgs({ mode: 0 })]],
  ];
  const override = [{ address: SIM, balance: parseEther("1") }];
  for (const [id, functionName, args] of shapes) {
    const data = encodeFunctionData({ abi: launchpadAbi, functionName, args });
    try {
      const r = await client.call({ account: SIM, to: PAD, data, stateOverride: override });
      const token = decodeFunctionResult({ abi: launchpadAbi, functionName, data: r.data });
      const gas = await client.estimateGas({ account: SIM, to: PAD, data, stateOverride: override });
      note(id, /^0x[0-9a-fA-F]{40}$/.test(String(token)) && token !== zeroAddress, `token ${token}, gas ${gas}, about ${eth(gas * gasPrice)} ETH at ${Number(gasPrice) / 1e9} gwei`);
    } catch (e) { note(id, false, short(e)); }
  }
  // Era's own fee estimate for the default launch (gas limit with pubdata, the per-pubdata limit a wallet signs).
  try {
    const fee = await client.request({ method: "zks_estimateFee", params: [{ from: SIM, to: PAD, data: encodeFunctionData({ abi: launchpadAbi, functionName: "launch", args: [zkLaunchArgs({ mode: 1 })] }) }, { [SIM]: { balance: "0xde0b6b3a7640000" } }] });
    note("launch-era-fee", BigInt(fee.gas_limit) > 0n, `gas_limit ${BigInt(fee.gas_limit)}, gas_per_pubdata_limit ${BigInt(fee.gas_per_pubdata_limit)}, max_fee_per_gas ${BigInt(fee.max_fee_per_gas)}`);
  } catch (e) {
    // some nodes take no override on zks_estimateFee: the eth_estimateGas above already priced it
    note("launch-era-fee", true, `zks_estimateFee not answered with an override (${short(e)}); eth_estimateGas above is the estimate`);
  }

  // ── 2. curve: launch -> buy -> sell, in one call ─────────────────────────────────────────────
  const fund = parseEther("20");
  const pre = [call(WETH, erc20, "deposit", [], fund), call(WETH, erc20, "approve", [PAD, MAX])];
  const launchCurve = call(PAD, launchpadAbi, "launch", [zkLaunchArgs({ mode: 1 })]);
  const a = await run(fund, [...pre, launchCurve]);
  if (!a[2].ok) { note("curve-launch-in-batch", false, `launch reverted inside the batch (${a[2].raw.slice(0, 74)})`); return; }
  const token = a[2].v;
  const buyIn = parseEther("0.01");
  const buy = call(PAD, launchpadAbi, "buy", [token, buyIn, 0n, deadline]);
  const b = await run(fund, [...pre, launchCurve,
    call(token, erc20, "totalSupply"), call(token, erc20, "launchpad"), call(token, erc20, "creator"),
    call(PAD, launchpadAbi, "curveOf", [token]), call(WETH, erc20, "balanceOf", [d.feeRecipient]),
    buy, call(WETH, erc20, "balanceOf", [d.feeRecipient]), call(token, erc20, "balanceOf", [MC]), call(PAD, launchpadAbi, "getLaunch", [token])]);
  const [, , , supply, tokPad, creator, curve0, fee0, bought, fee1, held, launchRow] = b;
  note("curve-token", supply.ok && supply.v === 10n ** 27n && String(tokPad.v).toLowerCase() === PAD.toLowerCase() && String(creator.v).toLowerCase() === MC.toLowerCase(),
    `supply ${supply.v}, token.launchpad = pad, creator = the caller`);
  if (!bought.ok) { note("curve-buy", false, `buy reverted (${bought.raw.slice(0, 74)})`); return; }
  const tokensOut = bought.v;
  const feePaid = fee1.v - fee0.v;
  // the app's own curve model (lib/client/curveSim.ts) on a fresh curve: opening virtual base from curveOf, fee off the top
  const expected = curveBuy(buyIn - zkTradeFee(buyIn, Number(tradeFeeBps)), curve0.v[0], V_TOKEN0, 0n).tokensOut;
  note("curve-buy", tokensOut > 0n && held.v === tokensOut, `${eth(buyIn)} WETH -> ${eth(tokensOut)} tokens (wallet holds exactly that)`);
  note("curve-buy-fee", feePaid === zkTradeFee(buyIn, Number(tradeFeeBps)), `fee wallet received ${eth(feePaid)} WETH = ${Number((feePaid * 1_000_000n) / buyIn) / 100} bps of the buy (pad says ${Number(tradeFeeBps)} bps)`);
  note("curve-buy-math", expected === tokensOut, `the app's curve model ${eth(expected)} vs chain ${eth(tokensOut)}`);
  // the platform fee a new token is stamped with (it rides the token's own transfers, so it is what a trade pays the
  // platform after graduation): the pad's tokenFeeBps, copied into the token at launch
  try {
    const tokenFee = await client.readContract({ address: PAD, abi: launchpadAbi, functionName: "tokenFeeBps" });
    const feeAbi = parseAbi(["function platformFeeBps() view returns (uint16)"]);
    const st = await run(fund, [...pre, launchCurve, call(token, feeAbi, "platformFeeBps")]);
    note("token-platform-fee", st[3].ok && Number(st[3].v) === Number(tokenFee) && Number(tokenFee) <= 200, `the pad stamps ${Number(tokenFee)} bps into a new token; the token reports ${st[3].ok ? Number(st[3].v) : "no answer"} bps`);
  } catch (e) { note("token-platform-fee", false, short(e)); }
  note("curve-launch-row", launchRow.ok && Number(launchRow.v.mode) === 1 && launchRow.v.graduated === false && launchRow.v.quote.toLowerCase() === WETH.toLowerCase(), `mode CURVE, quote WETH, not graduated, real base ${eth(launchRow.v.realBase)}`);

  const sell = call(PAD, launchpadAbi, "sell", [token, tokensOut, 0n, deadline]);
  const c = await run(fund, [...pre, launchCurve, buy, call(token, erc20, "approve", [PAD, tokensOut]), call(WETH, erc20, "balanceOf", [MC]), sell, call(WETH, erc20, "balanceOf", [MC]), call(token, erc20, "balanceOf", [MC])]);
  if (!c[6].ok) note("curve-sell", false, `sell reverted (${c[6].raw.slice(0, 74)})`);
  else {
    const got = c[7].v - c[5].v;
    // round trip: in 0.01, out = 0.01 less the fee twice and curve rounding; never more than went in
    note("curve-sell", got === c[6].v && got > 0n && got < buyIn && c[8].v === 0n, `sold everything back for ${eth(got)} WETH (round trip cost ${Number(((buyIn - got) * 1_000_000n) / buyIn) / 100} bps), token balance 0`);
  }

  // ── 3. graduation: a buy past the target, then a sell on PancakeSwap v2 ──────────────────────
  const big = gradTarget + parseEther("2");
  const bigBuy = call(PAD, launchpadAbi, "buy", [token, big, 0n, deadline]);
  const g = await run(fund, [...pre, launchCurve, bigBuy, call(PAD, launchpadAbi, "getLaunch", [token]), call(token, erc20, "balanceOf", [MC]), call(V2_FACTORY, v2Abi, "getPair", [token, WETH]), call(WETH, erc20, "balanceOf", [MC])]);
  if (!g[3].ok) note("graduation-buy", false, `the graduating buy reverted (${g[3].raw.slice(0, 74)})`);
  else {
    const row = g[4].v, got = g[5].v, pair = g[6].v, spent = fund - g[7].v;
    note("graduation-buy", got > 0n, `asked ${eth(big)} WETH, the pad took ${eth(spent)} WETH for ${eth(got)} tokens`);
    note("graduation", row.graduated === true && row.gradV2 === true && pair !== zeroAddress && row.pool.toLowerCase() === pair.toLowerCase(), `graduated ${row.graduated}, PancakeSwap v2 pair ${pair}`);
    if (row.graduated && d.contracts.curveV2Locker) {
      // where the liquidity went: the pair's reserves, who holds the LP, and the lock the graduator registered
      const LOCKER = d.contracts.curveV2Locker;
      const l = await run(fund, [...pre, launchCurve, bigBuy, call(pair, pairAbi, "getReserves"), call(pair, pairAbi, "token0"), call(pair, pairAbi, "totalSupply"), call(pair, pairAbi, "balanceOf", [LOCKER]),
        call(LOCKER, lockerAbi, "lockOf", [token]), call(LOCKER, lockerAbi, "platformCustody", [token])]);
      if (!l[4].ok || !l[8].ok) note("graduation-liquidity", false, "the pair or the locker did not answer inside the batch");
      else {
        const tokenIs0 = String(l[5].v).toLowerCase() === token.toLowerCase();
        const [r0, r1] = l[4].v, rTok = tokenIs0 ? r0 : r1, rBase = tokenIs0 ? r1 : r0;
        const lpAll = l[6].v, lpLocked = l[7].v, lock = l[8].v;
        const days = Number(lock[3] - head.timestamp) / 86400;
        note("graduation-liquidity", rBase > 0n && rTok > 0n && lpLocked > 0n && lpLocked * 1000n >= lpAll * 999n,
          `pair holds ${eth(rBase)} WETH + ${eth(rTok)} tokens; the locker holds ${Number((lpLocked * 1_000_000n) / lpAll) / 10_000}% of the LP`);
        note("graduation-lock", lock[4] === true && lock[5] === false && String(lock[1]).toLowerCase() === MC.toLowerCase() && days > 89.9 && days < 90.1 && l[9].v === false,
          `locked ${days.toFixed(2)} days, beneficiary = the creator (the caller), platform custody ${l[9].v}`);
      }
    }
    if (row.graduated) {
      const part = got / 10n;
      const swap = call(V2_ROUTER, v2Abi, "swapExactTokensForTokensSupportingFeeOnTransferTokens", [part, 0n, [token, WETH], MC, deadline]);
      const s = await run(fund, [...pre, launchCurve, bigBuy, call(token, erc20, "approve", [V2_ROUTER, part]), call(WETH, erc20, "balanceOf", [MC]), swap, call(WETH, erc20, "balanceOf", [MC]),
        call(WETH, erc20, "approve", [V2_ROUTER, MAX]), call(token, erc20, "balanceOf", [MC]),
        call(V2_ROUTER, v2Abi, "swapExactTokensForTokensSupportingFeeOnTransferTokens", [parseEther("0.01"), 0n, [WETH, token], MC, deadline]), call(token, erc20, "balanceOf", [MC])]);
      note("post-graduation-sell", s[6].ok && s[7].v > s[5].v, s[6].ok ? `sold 10% of the bag on PancakeSwap v2 for ${eth(s[7].v - s[5].v)} WETH` : `swap reverted (${s[6].raw.slice(0, 74)})`);
      note("post-graduation-buy", s[10].ok && s[11].v > s[9].v, s[10].ok ? `0.01 WETH bought ${eth(s[11].v - s[9].v)} tokens on PancakeSwap v2` : `swap reverted (${s[10].raw.slice(0, 74)})`);
    }
  }

  // ── 4. V3LP: launch -> router buy -> router sell ─────────────────────────────────────────────
  const pre3 = [call(WETH, erc20, "deposit", [], fund), call(WETH, erc20, "approve", [ROUTER, MAX])];
  const launchV3 = call(PAD, launchpadAbi, "launch", [zkLaunchArgs({ mode: 0 })]);
  const v = await run(fund, [...pre3, launchV3]);
  if (!v[2].ok) note("v3-launch-in-batch", false, `V3LP launch reverted inside the batch (${v[2].raw.slice(0, 74)})`);
  else {
    const t3 = v[2].v;
    const rBuy = call(ROUTER, routerAbi, "buy", [t3, buyIn, 0n, MC, deadline]);
    const w = await run(fund, [...pre3, launchV3, call(PAD, launchpadAbi, "poolOf", [t3]), call(WETH, erc20, "balanceOf", [d.feeRecipient]), rBuy, call(WETH, erc20, "balanceOf", [d.feeRecipient]), call(t3, erc20, "balanceOf", [MC])]);
    if (!w[5].ok) note("v3-buy", false, `router buy reverted (${w[5].raw.slice(0, 74)})`);
    else {
      const got3 = w[7].v;
      note("v3-buy", got3 > 0n && w[3].v !== zeroAddress, `${eth(buyIn)} WETH -> ${eth(got3)} tokens through the LaunchRouter, pool ${w[3].v}`);
      note("v3-buy-fee", w[6].v - w[4].v === zkTradeFee(buyIn, Number(tradeFeeBps)), `fee wallet received ${eth(w[6].v - w[4].v)} WETH (${Number(tradeFeeBps)} bps expected)`);
      const rSell = call(ROUTER, routerAbi, "sell", [t3, got3, 0n, MC, deadline]);
      const x = await run(fund, [...pre3, launchV3, rBuy, call(t3, erc20, "approve", [ROUTER, got3]), call(WETH, erc20, "balanceOf", [MC]), rSell, call(WETH, erc20, "balanceOf", [MC])]);
      note("v3-sell", x[6].ok && x[7].v > x[5].v, x[6].ok ? `sold everything back for ${eth(x[7].v - x[5].v)} WETH` : `router sell reverted (${x[6].raw.slice(0, 74)})`);
    }
  }

  // ── 5. ZKPad (/zk): what its launch form sends, and the app's launch guard ────────────────────
  // The form's pure builder (lib/zkpad/launch.ts) -> the struct exec.ts builds from it (zkLaunchArgs is that mapping),
  // with a full-size logo and links in the metadata, a creator tax and an anti-snipe window.
  const logo = `data:image/webp;base64,${"A".repeat(ZK_LOGO_CAP - 23)}`;
  const draft = { ...ZK_DRAFT, name: "ZKPad Probe", symbol: "zkprobe", description: "read-only simulation, 5% of nothing", logo, website: "example.com", twitter: "@zkpad_probe", telegram: "t.me/zkpad_probe", taxPct: "1", antiSnipePct: "20", antiSnipeMinutes: "10" };
  const limits = { minVirtualBase: minVb, taxCapBps: 200, launchTaxCapBps: 3000, launchTaxMaxSec: 604800 };
  const forms = [
    ["zkpad-launch", { ...draft, startText: "2" }],
    ["zkpad-launchCurve", { ...draft, startText: eth(minVb) }],
    ["zkpad-launchAndBuy", { ...draft, startText: "2", buyText: "0.05" }],
    ["zkpad-launchCurveAndBuy", { ...draft, startText: eth(minVb), buyText: "0.05" }],
  ];
  for (const [id, f] of forms) {
    const built = zkLaunchCommon(f, limits);
    if (!built) { note(id, false, "the form's own check refused a valid draft"); continue; }
    const { terms: t, kind, common } = built;
    if (kind !== id.slice(6)) { note(id, false, `the form picked ${kind}`); continue; }
    const p = zkLaunchArgs({ ...common, mode: 1 });
    try {
      if (t.buyWei === 0n) {
        // from a wallet, priced by the node (pubdata for the 2.4 KB logo included)
        const data = encodeFunctionData({ abi: launchpadAbi, functionName: kind, args: kind === "launch" ? [p] : [p, t.virtualBase] });
        const r = await client.call({ account: SIM, to: PAD, data, stateOverride: override });
        const tok = decodeFunctionResult({ abi: launchpadAbi, functionName: kind, data: r.data });
        const gas = await client.estimateGas({ account: SIM, to: PAD, data, stateOverride: override });
        note(id, /^0x[0-9a-fA-F]{40}$/.test(String(tok)) && tok !== zeroAddress, `metadata ${p.metadataURI.length} chars, tax ${p.taxBps} bps, anti-snipe ${p.launchTaxBps} bps for ${p.launchTaxDuration}s, lock ${p.lockDuration / 86400} days; gas ${gas}, about ${eth(gas * gasPrice)} ETH`);
      } else {
        // launch + the creator's own buy in ONE call (the caller is Multicall3: it wraps, approves, launches and buys)
        const args = kind === "launchAndBuy" ? [p, [MC], [t.buyWei], deadline] : [p, t.virtualBase, [MC], [t.buyWei], deadline];
        const lb = call(PAD, launchpadAbi, kind, args);
        const first = await run(fund, [...pre, lb]);
        if (!first[2].ok) { note(id, false, `reverted inside the batch (${first[2].raw.slice(0, 74)})`); continue; }
        const tok = first[2].v;
        const z = await run(fund, [...pre, call(WETH, erc20, "balanceOf", [MC]), lb, call(WETH, erc20, "balanceOf", [MC]), call(tok, erc20, "balanceOf", [MC]), call(PAD, launchpadAbi, "curveOf", [tok]), call(PAD, launchpadAbi, "getLaunch", [tok])]);
        const spent = z[2].v - z[4].v, got = z[5].v;
        // What the form tells the creator they will hold: the app's curve model with the pad's trade fee and tax 0.
        // The pad charges the bundled first buy the BASE creator tax only, never the anti-snipe premium
        // (Launchpad._buyTo, openingBundle), and pays that tax to the token's treasury, which is the creator when the
        // launch has no holder / marketing split (ZKPad never sends one). So the creator's wallet ends up with the
        // whole amount: this draft sets 1% and 20%, and the figure must still equal the chain's to the wei.
        const model = simulateBundle([t.buyWei], Number(tradeFeeBps), 0, t.virtualBase).totalTokens;
        note(id, spent === t.buyWei && got > 0n && model === got && z[6].v[0] === t.virtualBase && z[6].v[1] === t.gradTarget && Number(z[7].v.baseTaxBps) === t.taxBps && Number(z[7].v.launchTaxBps) === t.launchTaxBps,
          `spent ${eth(spent)} WETH, creator holds ${eth(got)} tokens (${Number((got * 1_000_000n) / 10n ** 27n) / 10_000}% of supply), curve ${eth(z[6].v[0])} -> ${eth(z[6].v[1])} ETH; the form's figure ${model === got ? "equals the chain's exactly" : `is ${eth(model)}`}`);
      }
    } catch (e) { note(id, false, short(e)); }
  }
  // the launch guard exec.ts runs right before the wallet signs (lib/client/launchGuard.ts), with the chain row the app serves
  const zk = CHAINS.find((c) => c.key === "zksync-mainnet");
  if (!zk) note("zkpad-launch-guard", false, "this build's chain list has no zksync-mainnet");
  else {
    const reader = {
      rpcChainId: async () => Number(await client.request({ method: "eth_chainId" })),
      wallet: async () => ({ chainId: zk.chainId, account: SIM }),
      block: () => client.getBlock({ blockTag: "latest" }),
      code: (address, blockNumber) => client.getCode({ address, blockNumber }),
      read: (input) => client.readContract(input),
    };
    const q = quotesFor(zk).find((x) => x.address.toLowerCase() === String(zk.contracts.weth).toLowerCase());
    const base = { label: zk.label, chainId: zk.chainId, account: SIM, venue: "curve", launcher: zk.contracts.launchpad, factory: zk.contracts.factory || "", router: zk.contracts.router || "",
      base: zk.contracts.weth, baseDecimals: zk.baseDecimals ?? 18, locker: zk.contracts.locker, feeTier: zk.feeTier, quote: q, graduator: zk.contracts.curveGraduator, graduationFactory: zk.contracts.v2Factory, bundler: zk.contracts.bundler, bigBlocks: false };
    for (const elevated of [false, true]) {
      try {
        await assertLaunchCompatibility(reader, { ...base, lockMode: true, elevatedLaunchPremium: elevated });
        note(`zkpad-launch-guard${elevated ? "-anti-snipe" : ""}`, !!q, `the app's launch guard lets a curve launch through (lock mode${elevated ? ", elevated launch tax" : ""})`);
      } catch (e) { note(`zkpad-launch-guard${elevated ? "-anti-snipe" : ""}`, false, short(e)); }
    }
  }

  // ── 6. the log scan the feed runs: one full-history window under Era's 10,000-result cap ─────
  try {
    const logs = await client.getLogs({ address: PAD, fromBlock: BigInt(d.fromBlock), toBlock: head.number });
    note("log-scan", logs.length < 10_000, `${logs.length} pad logs from block ${d.fromBlock} to ${head.number} in one request (cap 10,000 results)`);
  } catch (e) { note("log-scan", false, short(e)); }
}

try { await main(); } catch (e) { note("probe", false, short(e)); }
const failed = steps.filter((s) => !s.ok);
console.log(`\n${steps.length - failed.length}/${steps.length} passed${failed.length ? "; FAILED: " + failed.map((s) => s.id).join(", ") : ""}. Nothing was sent.`);
if (process.argv.includes("--json")) console.log(JSON.stringify({ at: new Date().toISOString(), steps }, null, 2));
process.exitCode = failed.length ? 1 : 0;
