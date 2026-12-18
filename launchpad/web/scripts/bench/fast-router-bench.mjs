// Fast-router baseline bench (READ-ONLY, Arc mainnet 5042). Nothing is signed or spent.
//
//   node scripts/bench/fast-router-bench.mjs [--out file.json]
//
// Measures, from this machine:
//   1. per-host RPC round trip: eth_call p50/p95 and the SEND path (eth_sendRawTransaction of a malformed tx: the node
//      rejects it at once, so the timing is the network + node front door a real send pays);
//   2. the CURRENT click path: the serial reads tradeClient (lib/client/exec.ts) makes between the click and the
//      wallet prompt on a pad-v3 token, replayed as the same number of real eth_calls through the site's transport
//      order (its own proxy first, then Tenderly), plus the wallet's own pre-send reads;
//   3. the FAST path's click work: a local quote from cached pool state (no RPC), timed;
//   4. head detection: how long after a block appears a 250 ms poll (today) vs a 100 ms race over the two fastest
//      hosts (fast path) sees it - the receipt wait is that plus inclusion;
//   5. output at the same moment: Uniswap v4 (V4Quoter, on chain), KyberSwap and LI.FI quotes for the same trade,
//      against UniRouter's net (same pool, after its 0.30% fee).
import { encodeFunctionData, decodeFunctionResult, parseAbi } from "viem";
import { writeFileSync } from "node:fs";

const HOSTS = {
  "unipad proxy": "https://unipad.club/launchpad/api/arc/rpc",
  tenderly: "https://arc.gateway.tenderly.co",
  circle: "https://rpc.mainnet.arc.io",
  blockdaemon: "https://rpc.blockdaemon.mainnet.arc.io",
  quicknode: "https://rpc.quicknode.mainnet.arc.io",
  thirdweb: "https://5042.rpc.thirdweb.com",
};
const USDC = "0x3600000000000000000000000000000000000000";
const GLITCH = "0x08AdbF431569A1AaCAC2606d2aDCD18F4eBF2A71";
const GLITCH_HOOK = "0x19B58A4555760558763D62f16250bb1890182044";
const DUKE = "0xEd48AB5C1FE3C369e3C06764Fa3a7A524A52353a";
const V4_QUOTER = "0x8dc178efb8111bb0973dd9d722ebeff267c98f94";
const FEE_BPS = 30n;

const ms = () => Number(process.hrtime.bigint()) / 1e6;
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))].toFixed(1) : null; };
let id = 0;
async function rpc(url, method, params, timeout = 6000) {
  const t = ms();
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: "https://unipad.club" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeout) });
  const j = await r.json().catch(() => ({ error: { message: `HTTP ${r.status}` } }));
  return { ms: ms() - t, ok: r.ok && !(j.error && method !== "eth_sendRawTransaction"), result: j.result, error: j.error };
}
const balCall = (who) => [{ to: USDC, data: encodeFunctionData({ abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [who] }) }, "latest"];

async function hostBench(name, url) {
  const calls = [], sends = [];
  let fails = 0;
  await rpc(url, "eth_blockNumber", []).catch(() => {}); // open the keep-alive socket first (a trade path is warm)
  for (let i = 0; i < 15; i++) {
    try { const r = await rpc(url, "eth_call", balCall(GLITCH_HOOK)); r.ok ? calls.push(r.ms) : fails++; } catch { fails++; }
  }
  for (let i = 0; i < 5; i++) {
    try { const r = await rpc(url, "eth_sendRawTransaction", ["0x00"]); sends.push(r.ms); } catch { fails++; }
  }
  return { name, call_p50: pct(calls, 50), call_p95: pct(calls, 95), send_p50: pct(sends, 50), fails, samples: calls.length };
}

// The current path: round trips between the click and the wallet prompt on a pad-v3 token through PadFeeRouter
// (tradeClient + tradeContext + feeRouteFor + tradeFunding + tradeApproval + simulateFeeRoute; read from the code,
// one entry per sequential await). Each is replayed as one real eth_call through the site's transport order.
const CURRENT_CLICK_READS = [
  "tradeContext: tokenPad (which pad owns the token)",
  "tradeContext: pad.getLaunch",
  "tradeContext: venueHookOf",
  "tradeContext: padV32",
  "tradeContext: quoteDecimalsInfo",
  "tradeClient: getBytecode x3 (parallel)",
  "tradeClient: input decimals",
  "feeRouteFor: router + appFeeBps",
  "tradeFunding: balanceOf",
  "tradeApproval: allowance",
  "simulateFeeRoute: eth_call of the trade",
];
// What a browser wallet does after it is handed a tx with no gas/fee fields (MetaMask: estimateGas, fee history,
// nonce) - the fast path pre-fills gas and fees, leaving the nonce read the wallet always does.
const WALLET_PRESEND_CURRENT = 3;
const WALLET_PRESEND_FAST = 1;

async function serialChain(url, n) {
  const t = ms();
  for (let i = 0; i < n; i++) { const r = await rpc(url, "eth_call", balCall(GLITCH_HOOK)); if (!r.ok) throw new Error(`replay read refused: ${JSON.stringify(r.error)}`); }
  return ms() - t;
}

async function headDetection(urls, pollMs, seconds) {
  // sees each new block number; reports the delay from the FIRST host-agnostic sighting (any poller) is not
  // possible in one process, so: run a 25 ms reference poller on the fastest host and measure each poller's lag
  const seen = new Map(); // block -> first time any reference saw it
  const lags = [];
  let stop = false;
  const ref = (async () => { while (!stop) { try { const r = await rpc(urls[0], "eth_blockNumber", []); const b = Number(r.result); if (!seen.has(b)) seen.set(b, ms()); } catch {} await new Promise((r) => setTimeout(r, 25)); } })();
  let last = 0;
  const poll = (async () => {
    while (!stop) {
      const t0 = ms();
      try {
        const rs = await Promise.any(urls.slice(0, pollMs === 250 ? 1 : 2).map((u) => rpc(u, "eth_blockNumber", [])));
        const b = Number(rs.result);
        if (b > last) { if (last && seen.has(b)) lags.push(Math.max(0, ms() - seen.get(b))); last = b; }
      } catch {}
      const left = pollMs - (ms() - t0);
      if (left > 0) await new Promise((r) => setTimeout(r, left));
    }
  })();
  await new Promise((r) => setTimeout(r, seconds * 1000));
  stop = true;
  await Promise.allSettled([ref, poll]);
  const blocks = [...seen.keys()].sort((a, b) => a - b);
  const gaps = blocks.slice(1).map((b, i) => (seen.get(b) - seen.get(blocks[i])) / (b - blocks[i]));
  return { poll_ms: pollMs, lag_p50: pct(lags, 50), lag_p95: pct(lags, 95), block_ms_p50: pct(gaps, 50), blocks: blocks.length };
}

const V4Q_ABI = parseAbi(["function quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes)) returns (uint256 amountOut, uint256 gasEstimate)"]);
async function v4Quote(url, amountIn) {
  const data = encodeFunctionData({ abi: V4Q_ABI, functionName: "quoteExactInputSingle", args: [[[GLITCH, USDC, 10000, 200, GLITCH_HOOK], false, amountIn, "0x"]] });
  const r = await rpc(url, "eth_call", [{ to: V4_QUOTER, data }, "latest"]);
  if (!r.ok) return { ms: r.ms, out: null, err: r.error?.message };
  return { ms: r.ms, out: decodeFunctionResult({ abi: V4Q_ABI, functionName: "quoteExactInputSingle", data: r.result })[0] };
}
async function timed(fn) { const t = ms(); try { return { ms: ms() - t + 0, ...(await fn()), ms2: ms() - t }; } catch (e) { return { ms2: ms() - t, err: String(e?.message ?? e).slice(0, 120) }; } }
async function kyber(tin, tout, amt) {
  const r = await fetch(`https://aggregator-api.kyberswap.com/arc/api/v1/routes?tokenIn=${tin}&tokenOut=${tout}&amountIn=${amt}`, { headers: { "x-client-id": "unipad-bench" }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  return { out: j?.data?.routeSummary?.amountOut ? BigInt(j.data.routeSummary.amountOut) : null, gas: j?.data?.routeSummary?.gas, hops: j?.data?.routeSummary?.route?.flat().length };
}
async function lifi(tin, tout, amt) {
  const r = await fetch(`https://li.quest/v1/quote?fromChain=5042&toChain=5042&fromToken=${tin}&toToken=${tout}&fromAmount=${amt}&fromAddress=0x1111111111111111111111111111111111111111`, { signal: AbortSignal.timeout(20000) });
  const j = await r.json();
  return { out: j?.estimate?.toAmount ? BigInt(j.estimate.toAmount) : null, tool: j?.tool, feeBps: j?.estimate?.feeCosts?.map((f) => f.percentage).join(",") };
}

// ── the fast path's click work: one exact-input v4 quote over a single range from cached slot0/liquidity ──
const Q96 = 1n << 96n;
function localQuote(sqrtP, L, amountIn, lpFeePips) {
  const net = (amountIn * (1_000_000n - lpFeePips)) / 1_000_000n;
  const next = sqrtP + (net * Q96) / L;
  return (L * Q96 * (next - sqrtP)) / next / sqrtP;
}

async function main() {
  const out = { at: new Date().toISOString(), hosts: [], current: {}, fast: {}, heads: [], quotes: [] };
  console.log("1) per-host round trips (warm socket) ...");
  for (const [n, u] of Object.entries(HOSTS)) {
    const h = await hostBench(n, u).catch((e) => ({ name: n, err: String(e.message) }));
    out.hosts.push(h);
    console.log("  ", JSON.stringify(h));
  }
  const healthy = out.hosts.filter((h) => h.call_p50 != null && !h.fails && h.name !== "unipad proxy").sort((a, b) => a.call_p50 - b.call_p50);
  const fastest = healthy.map((h) => HOSTS[h.name]);

  console.log("2) current click path replay (site transport order: proxy first) ...");
  const reps = [];
  for (let i = 0; i < 3; i++) reps.push(await serialChain(HOSTS["unipad proxy"], CURRENT_CLICK_READS.length));
  const proxyHost = out.hosts.find((h) => h.name === "unipad proxy");
  const walletHost = out.hosts.find((h) => h.name === "circle"); // the RPC a wallet adds for Arc (chains.ts rpcUrl)
  out.current = {
    reads: CURRENT_CLICK_READS,
    click_to_prompt_ms_p50: pct(reps, 50),
    wallet_presend_reads: WALLET_PRESEND_CURRENT,
    wallet_presend_ms: +(WALLET_PRESEND_CURRENT * (walletHost?.call_p50 ?? 0)).toFixed(1),
    send_ms: walletHost?.send_p50,
    proxy_call_p50: proxyHost?.call_p50,
  };
  console.log("  ", JSON.stringify(out.current));

  console.log("3) fast path click work (local quote, cached state) ...");
  const t0 = ms();
  let acc = 0n;
  for (let i = 0; i < 10_000; i++) acc += localQuote(79228162514264337593543950336n * 31n, 10n ** 24n, 25_000_000n + BigInt(i), 10_000n);
  const perQuoteUs = ((ms() - t0) / 10_000) * 1000;
  out.fast = {
    click_reads: 0,
    local_quote_us: +perQuoteUs.toFixed(2),
    wallet_presend_reads: WALLET_PRESEND_FAST,
    wallet_presend_ms: +(WALLET_PRESEND_FAST * (walletHost?.call_p50 ?? 0)).toFixed(1),
    fastest_hosts: healthy.slice(0, 2).map((h) => h.name),
    send_ms: healthy[0]?.send_p50,
    _sink: String(acc).length,
  };
  console.log("  ", JSON.stringify(out.fast));

  console.log("4) head detection (20 s each) ...");
  if (fastest.length) {
    out.heads.push(await headDetection([HOSTS["unipad proxy"]], 250, 20));
    out.heads.push(await headDetection(fastest, 100, 20));
  }
  for (const h of out.heads) console.log("  ", JSON.stringify(h));

  console.log("5) output for the same trade at the same moment (25 USDC -> GLITCH) ...");
  const amt = 25_000_000n;
  const net = amt - (amt * FEE_BPS) / 10_000n;
  const [uniRaw, uniNet, ky, li] = await Promise.all([
    v4Quote(fastest[0] ?? HOSTS.tenderly, amt),
    v4Quote(fastest[0] ?? HOSTS.tenderly, net),
    timed(() => kyber(USDC, GLITCH, amt)),
    timed(() => lifi(USDC, GLITCH, amt)),
  ]);
  out.quotes.push({
    pair: "USDC->GLITCH (Arc v4 1% pool, fee-taking hook)", amountIn: String(amt),
    uniswap_v4_quoter: { ms: +uniRaw.ms.toFixed(1), out: String(uniRaw.out ?? uniRaw.err) },
    unirouter_net_of_0_30pct: { ms: +uniNet.ms.toFixed(1), out: String(uniNet.out ?? uniNet.err) },
    kyberswap: { ms: +(ky.ms2 ?? 0).toFixed(1), out: String(ky.out ?? ky.err), gas: ky.gas },
    lifi: { ms: +(li.ms2 ?? 0).toFixed(1), out: String(li.out ?? li.err), tool: li.tool, fee: li.feeBps },
  });
  const [kyD, liD] = await Promise.all([timed(() => kyber(USDC, DUKE, 20_000_000n)), timed(() => lifi(USDC, DUKE, 20_000_000n))]);
  out.quotes.push({ pair: "USDC->DUKE (UniPad pad v3 token)", amountIn: "20000000", kyberswap: { ms: +(kyD.ms2 ?? 0).toFixed(1), out: String(kyD.out ?? kyD.err) }, lifi: { ms: +(liD.ms2 ?? 0).toFixed(1), out: String(liD.out ?? liD.err), tool: liD.tool } });
  for (const q of out.quotes) console.log("  ", JSON.stringify(q));

  const i = process.argv.indexOf("--out");
  if (i > 0) writeFileSync(process.argv[i + 1], JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
