// STARKPad DEX replay harness: READ-ONLY mainnet dry runs (starknet_simulateTransactions; nothing is
// signed or sent). For real trade sizes and pairs (recent Ekubo Core Swapped events between major
// tokens), every route is built for the same sender and simulated at ONE pinned block:
//   E  = Ekubo app (Ekubo's quoter split, executed by Ekubo's router)
//   A  = AVNU (its quote, built for the sender)
//   R1 = StarkPad Router v1 (the live planner lib/server/starknet/aggregator.ts planRoute, executed by the router)
//   DL = STARKPad DEX engine v2, own local route only
//   D  = STARKPad DEX engine v2 as shipped: the best of its local route and its floors (Ekubo, AVNU), chosen by QUOTE
// Output is what the sender actually received in the dry run. Paced (TRADE_GAP_MS) and budgeted: run it in the
// background, never against the live site's endpoints.
//   node --conditions=react-server scripts/starkpad-dex-replay.mjs  [N=200] [OUT=file.jsonl] [TRADE_GAP_MS=25000]
import { register, registerHooks } from "node:module";
import { appendFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
process.env.STARKPAD_DEX_RPC_PER_MIN ??= "240";

const { planRoute, ekuboRouted } = await import("../lib/server/starknet/aggregator.ts");
const { ekuboRouterCalls, routerCalls } = await import("../lib/starknet/aggregator.ts");
const { dexQuote, candidateCalls, ROUTER_V1 } = await import("../lib/server/starknet/dex/engine.ts");
const { poolsFor, stopGraph, graphStats, HUBS } = await import("../lib/server/starknet/dex/graph.ts");
const { setDexPaused } = await import("../lib/server/starknet/dex/budget.ts");
const { rateBySwap } = await import("../lib/starknet/dex/pools.ts");
const { executeCalldata, tokenDeltas } = await import("../lib/server/starknet/sim.ts");
const { snRpc } = await import("../lib/server/starknet/rpc.ts");
const { EKUBO } = await import("../lib/starknet/constants.ts");

const N = Number(process.env.N ?? 200);
const OUT = process.env.OUT ?? `/tmp/starkpad-dex-replay-${Date.now()}.jsonl`;
const GAP = Number(process.env.TRADE_GAP_MS ?? 25_000);
const AVNU_API = "https://starknet.api.avnu.fi";

const TOK = {
  STRK: ["0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", 18],
  ETH: ["0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", 18],
  USDC: ["0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", 6],
  "USDC.e": ["0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", 6],
  USDT: ["0x68f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", 6],
  WBTC: ["0x3fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac", 8],
  EKUBO: ["0x75afe6402ad5a5c20dd25e10ec3b3986acaa647b77e4ae24b0cbc9a54a27a87", 18],
};
const symOf = (a) => Object.keys(TOK).find((k) => BigInt(TOK[k][0]) === BigInt(a));
/** Existing mainnet accounts holding a lot of each sell token (found 2026-12-13 from transfers; dry runs only). */
const SENDER = {
  STRK: "0x480fe00159efaaede9732e3b62bad02fe439c706faebaae75589a27e3e52d8c", // a swapping account (the old holder 0x1176…3d8 is not an account: its __execute__ reverts)
  ETH: "0x49b98a0d4cf28756df8c629eacda0429723f9b08f4176090b6d5630a49eac2f",
  USDC: "0x360fb3a51bd291e5db0892b6249918a5689bc61760adcb350fe39cd725e1d22",
};
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Never run while a STARKPad release is staging (its checks quote through the same providers). */
const releasing = () => { try { return execSync('pgrep -fl "ship-release|release-prebuilt" || true', { encoding: "utf8" }).trim().length > 0; } catch { return false; } };
async function holdForRelease() {
  let said = false;
  while (releasing()) {
    if (!said) console.log("[replay] a release is staging: paused"), (said = true), setDexPaused(true);
    await sleep(30_000);
  }
  if (said) console.log("[replay] release done: resuming"), setDexPaused(false);
}

// --- pacing for outside HTTP (this host's IP serves the live site) ---
const lastCall = {};
async function paced(host, minGapMs, f) {
  const wait = (lastCall[host] ?? 0) + minGapMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall[host] = Date.now();
  return f();
}

// --- balances, trades ---
async function balanceOf(token, who) {
  const r = await snRpc("starknet_call", { request: { contract_address: pad(token), entry_point_selector: "0x2e4263afad30923c891518314c3c95dbe830a16874e8abc5777a9a20b54c76e", calldata: [pad(who)] }, block_id: "latest" });
  return BigInt(r[0]) + (BigInt(r[1] ?? 0) << 128n);
}

async function realTrades() {
  const head = await snRpc("starknet_blockNumber", []);
  const SW = "0x157717768aca88da4ac4279765f09f4d0151823d573537fbbeb950cdbd9a870";
  const rows = [];
  let token;
  for (let pages = 0; pages < 30; pages++) {
    const r = await snRpc("starknet_getEvents", { filter: { from_block: { block_number: head - 60_000 }, to_block: { block_number: head }, address: EKUBO.core, keys: [[SW]], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) } });
    for (const e of r.events) {
      const d = e.data;
      const s0 = symOf(d[1]), s1 = symOf(d[2]);
      if (!s0 || !s1) continue;
      const a0 = BigInt(d[12]) * (BigInt(d[13]) ? -1n : 1n), a1 = BigInt(d[14]) * (BigInt(d[15]) ? -1n : 1n);
      const [sell, buy, amt] = a0 > 0n ? [s0, s1, a0] : [s1, s0, a1];
      if (!SENDER[sell] || amt <= 0n) continue;
      rows.push({ sell, buy, amount: amt, block: e.block_number });
    }
    token = r.continuation_token;
    if (!token) break;
    await sleep(1500);
  }
  return rows;
}

// --- routes ---
async function avnuQuote(sell, buy, amount, taker) {
  return paced("avnu", 2500, async () => {
    const q = new URLSearchParams({ sellTokenAddress: sell, buyTokenAddress: buy, sellAmount: "0x" + amount.toString(16), takerAddress: taker, size: "1" });
    const r = await fetch(`${AVNU_API}/swap/v3/quotes?${q}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    const j = r?.ok ? await r.json().catch(() => null) : null;
    return Array.isArray(j) && j[0]?.quoteId ? { quoteId: j[0].quoteId, out: BigInt(j[0].buyAmount) } : null;
  });
}
async function avnuBuild(quoteId, taker) {
  return paced("avnu", 2500, async () => {
    const r = await fetch(`${AVNU_API}/swap/v3/build`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteId, takerAddress: taker, slippage: 0.05, includeApprove: true }), signal: AbortSignal.timeout(8000) }).catch(() => null);
    const j = r?.ok ? await r.json().catch(() => null) : null;
    return Array.isArray(j?.calls) ? j.calls.map((c) => ({ contract_address: c.contractAddress, entry_point: c.entrypoint, calldata: c.calldata.map((x) => "0x" + BigInt(x).toString(16)) })) : null;
  });
}

async function simulate(sender, calls, block, nonce) {
  if (!calls) return null;
  const big = { max_amount: "0x0", max_price_per_unit: "0x0" };
  const tx = { type: "INVOKE", version: "0x3", sender_address: pad(sender), calldata: executeCalldata(calls), signature: [], nonce: "0x" + nonce.toString(16),
    resource_bounds: { l1_gas: big, l1_data_gas: big, l2_gas: { max_amount: "0x2540be400", max_price_per_unit: "0x0" } }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" };
  try {
    const out = await snRpc("starknet_simulateTransactions", { block_id: { block_number: block }, transactions: [tx], simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"] }, { timeoutMs: 25_000 });
    const inv = out?.[0]?.transaction_trace?.execute_invocation;
    if (!inv || inv.revert_reason) return { ok: false, reason: String(inv?.revert_reason ?? "no trace").slice(0, 160) };
    const events = [];
    const walk = (x) => { for (const e of x.events ?? []) events.push({ ...e, from: x.contract_address }); for (const c of x.calls ?? []) walk(c); };
    walk(inv);
    return { ok: true, events, feeFri: BigInt(out[0].fee_estimation?.overall_fee ?? 0) };
  } catch (e) {
    return { ok: false, reason: String(e.message).slice(0, 160) };
  }
}
const received = (sim, sender, buy) => (sim?.ok ? tokenDeltas(sim.events, sender).get(pad(buy)) ?? 0n : 0n);

async function rateFromGraph(from, to) {
  // raw `to` per raw `from`, by a 50-token probe swap through the graph (the engine's own valuation)
  if (BigInt(from) === BigInt(to)) return 1;
  const { pools, world } = await poolsFor(from, to, 2_000);
  return rateBySwap(pools, from, to, 50n * 10n ** 18n, world, HUBS, 2);
}

// --- main ---
console.log(`[replay] writing ${OUT}`);
await holdForRelease();
const all = await realTrades();
const bal = {};
for (const s of Object.keys(SENDER)) bal[s] = await balanceOf(TOK[s][0], SENDER[s]);
// value in USD (USDC raw / 1e6) to stratify sizes
// a cold graph prices nothing: wait (up to 10 min) until every sell token has a USD rate, or stop
const usdPerRaw = {};
for (const s of Object.keys(SENDER)) {
  for (let t0 = Date.now(); !(usdPerRaw[s] > 0); ) {
    await holdForRelease();
    if (s === "USDC") { usdPerRaw[s] = 1e-6; break; }
    // sizing only needs a spot price: one Ekubo quoter call for ~$20 worth (the graph may still be loading)
    const probe = s === "ETH" ? 10n ** 16n : 500n * 10n ** 18n;
    const q = await paced("ekubo-quoter", 1500, () => ekuboRouted(TOK[s][0], TOK.USDC[0], probe)).catch(() => null);
    usdPerRaw[s] = q?.expected ? Number(q.expected) / 1e6 / Number(probe) : 0;
    if (usdPerRaw[s] > 0) break;
    if (Date.now() - t0 > 10 * 60_000) throw new Error(`no USD rate for ${s}`);
    await sleep(15_000);
  }
}
console.log(`[replay] USD per raw unit ${JSON.stringify(usdPerRaw)}`);
const cand = all
  .map((t) => ({ ...t, amount: t.amount > (bal[t.sell] * 9n) / 10n ? (bal[t.sell] * 9n) / 10n : t.amount }))
  .filter((t) => t.amount > 0n)
  .map((t) => ({ ...t, usd: Number(t.amount) * usdPerRaw[t.sell] }))
  .filter((t) => t.usd >= 5);
// stratified: per sell token (each gets its share of N, at least N/5), real trades at log-spaced
// sizes over the WHOLE size range of that token's real trades, unique (pair, 2-digit size)
const picked = [];
const seen = new Set();
const groups = Object.keys(SENDER).map((s) => cand.filter((t) => t.sell === s).sort((a, b) => a.usd - b.usd)).filter((g) => g.length);
const share = groups.map((g) => Math.max(Math.floor(N / 5), Math.round((N * g.length) / cand.length)));
const scale = N / share.reduce((a, b) => a + b, 0);
groups.forEach((g, gi) => {
  const want = Math.max(1, Math.round(share[gi] * scale));
  let got = 0;
  for (let i = 0; i < want; i++) {
    // log-spaced target size over this token's real range, then the first unused real trade at or above it
    const lo = Math.log(g[0].usd), hi = Math.log(g[g.length - 1].usd);
    const target = Math.exp(lo + ((hi - lo) * i) / Math.max(1, want - 1));
    let start = g.findIndex((t) => t.usd >= target * 0.999);
    if (start < 0) start = g.length - 1;
    for (let j = start; j < g.length; j++) {
      const t = g[j];
      const k = `${t.sell}>${t.buy}:${t.usd.toPrecision(2)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      picked.push(t);
      got++;
      break;
    }
  }
});
picked.splice(N);
picked.sort((a, b) => a.block - b.block);
console.log(`[replay] ${all.length} real swaps between majors, ${cand.length} usable, ${picked.length} picked; balances ${JSON.stringify(Object.fromEntries(Object.entries(bal).map(([k, v]) => [k, v.toString()])))}`);
writeFileSync(OUT, "");
// warm the pool graph for every pair first (loads queue under the DEX budget), so the replay measures the engine warm
{
  const t0 = Date.now();
  let idle = 0;
  const pairs = [...new Set(picked.map((t) => `${t.sell}>${t.buy}`))];
  for (const p of pairs) void poolsFor(TOK[p.split(">")[0]][0], TOK[p.split(">")[1]][0], 1);
  for (;;) {
    await sleep(15_000);
    await holdForRelease();
    const g = graphStats();
    console.log(`[replay] warming: ${g.live} pools live, ${g.loading} loading, ${g.loadFails} failed, ${Math.round((Date.now() - t0) / 1000)} s`);
    // done when pools are live and nothing is queued twice in a row (discovery waits on the history backfill first)
    idle = g.live > 0 && g.loading === 0 && g.queued === 0 ? idle + 1 : 0;
    if (idle >= 2 || Date.now() - t0 > 45 * 60_000) break;
    for (const p of pairs) void poolsFor(TOK[p.split(">")[0]][0], TOK[p.split(">")[1]][0], 1);
  }
}

for (const [n, t] of picked.entries()) {
  const sell = TOK[t.sell][0], buy = TOK[t.buy][0], sender = SENDER[t.sell], amt = t.amount;
  await holdForRelease();
  const row = { n, pair: `${t.sell}>${t.buy}`, amountIn: amt.toString(), usd: Math.round(t.usd * 100) / 100, srcBlock: t.block };
  try {
    // warm the pool graph for this pair (a cold pool loads under the DEX budget), then time a warm quote
    await poolsFor(sell, buy, 30_000);
    const [E, Aq, R1, D] = await Promise.all([
      paced("ekubo-quoter", 1500, () => ekuboRouted(sell, buy, amt)).catch(() => null),
      avnuQuote(sell, buy, amt, sender),
      planRoute(sell, buy, amt, ROUTER_V1, { allowSingleAggregator: true }).catch(() => null),
      dexQuote(sell, buy, amt, { taker: sender }),
    ]);
    row.ms = D.ms;
    row.quotes = { E: E?.expected?.toString() ?? null, A: Aq?.out?.toString() ?? null, R1: R1?.expected?.toString() ?? null, DL: D.candidates.find((c) => c.source === "local")?.out?.toString() ?? null, Dbest: D.best?.source ?? null };
    const local = D.candidates.find((c) => c.source === "local");
    row.localLabel = local?.label ?? null;
    const [cE, cA, cR1, cDL] = await Promise.all([
      E ? ekuboRouterCalls(EKUBO.router, { tokenIn: sell, tokenOut: buy, amountIn: amt, minOut: 1n, recipient: sender, paths: E.paths }) : null,
      Aq ? avnuBuild(Aq.quoteId, sender) : null,
      R1 ? routerCalls(ROUTER_V1, { tokenIn: sell, amountIn: amt, tokenOut: buy, minOut: 1n, recipient: sender, deadline: Math.floor(Date.now() / 1000) + 900, paths: R1.paths }) : null,
      local ? candidateCalls(local, { sell, buy, amountIn: amt, taker: sender, minOut: 1n, slippageBps: 100 }) : null,
    ]);
    const block = await snRpc("starknet_blockNumber", []);
    const nonce = BigInt(await snRpc("starknet_getNonce", { block_id: { block_number: block }, contract_address: pad(sender) }));
    const sims = {};
    for (const [k, c] of Object.entries({ E: cE, A: cA, R1: cR1, DL: cDL })) sims[k] = await simulate(sender, c, block, nonce);
    const rate = await rateFromGraph(TOK.STRK[0], buy); // raw buy per FRI
    row.block = block;
    row.sim = Object.fromEntries(Object.entries(sims).map(([k, s]) => [k, s ? { ok: s.ok, out: received(s, sender, buy).toString(), feeFri: s.feeFri?.toString() ?? null, gasOut: s.feeFri ? Math.floor(Number(s.feeFri) * rate).toString() : null, reason: s.reason } : null]));
    // D as shipped: dexBuild dry-runs its candidates (local, Ekubo, AVNU) on the same state and keeps
    // the best net of the real fee; here the same dry runs are the ones above, at one block and nonce
    row.Dquote = D.best?.source ?? null;
    const net = (k) => (row.sim[k]?.ok && BigInt(row.sim[k].out) > 0n ? BigInt(row.sim[k].out) - BigInt(row.sim[k].gasOut ?? 0) : null);
    const avail = ["DL", "E", "A"].filter((k) => (k !== "DL" || local) && (k !== "E" || E) && (k !== "A" || Aq) && net(k) !== null);
    const pick = avail.sort((a, b) => (net(b) > net(a) ? 1 : net(b) < net(a) ? -1 : 0))[0] ?? null;
    row.D = pick ? { via: pick, ...row.sim[pick] } : null;
  } catch (e) {
    row.error = String(e?.message ?? e).slice(0, 200);
  }
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  const s = row.sim ?? {};
  console.log(`[replay] ${n + 1}/${picked.length} ${row.pair} $${row.usd} E=${s.E?.out ?? "-"} A=${s.A?.out ?? "-"} R1=${s.R1?.out ?? "-"} DL=${s.DL?.out ?? "-"} D=${row.D?.via ?? "-"} local ${row.ms?.local ?? "-"}ms ${row.error ?? ""}`);
  await sleep(GAP);
}
console.log("[replay] done", JSON.stringify(graphStats()));
stopGraph();
process.exit(0);
