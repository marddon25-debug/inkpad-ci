#!/usr/bin/env node
// STARKPad swap/quote reliability probe. READ-ONLY: quotes, starknet_call and starknet_simulateTransactions only;
// nothing is signed or sent, no key or .env file is read. Runs the real server planner (lib/server/starknet/swap.ts
// planSwap) per venue against public mainnet RPCs and the venues' public APIs, plus each RPC node and each API alone.
//
//   node --conditions=react-server --import ./scripts/sn-server-register.mjs scripts/sn-swap-probe.mjs [--json out.json] [--site]
//
// --site: one gentle read of https://starkpad.fun (a page and one quote API call, 2 s apart; the app is served under
// /launchpad). Never load-tests it.
// STARKPAD_ROUTER defaults to the deployed StarkPad Router so its path is probed too.
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";

process.env.STARKPAD_ROUTER ||= "0x03481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee";
const WEB = new URL("../", import.meta.url).pathname;
const args = process.argv.slice(2);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : "";
const site = args.includes("--site");

const C = await import(WEB + "lib/starknet/constants.ts");
const { STARKPAD_TOKEN } = await import(WEB + "lib/starknet/featuredScrub.ts");
const rpc = await import(WEB + "lib/server/starknet/rpc.ts");
const swap = await import(WEB + "lib/server/starknet/swap.ts");
const agg = await import(WEB + "lib/server/starknet/aggregator.ts");
const { AVNU_API } = await import(WEB + "lib/server/starknet/prices.ts");
const { tokenMeta } = await import(WEB + "lib/server/starknet/tokens.ts");
const { decimalToRaw } = await import(WEB + "lib/server/starknet/launch.ts");

const rows = [];
const time = async (name, f, ms = 15_000) => {
  const t0 = performance.now();
  let ok = false, detail = "";
  try {
    const v = await Promise.race([f(), new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms} ms`)), ms))]);
    ok = v !== null && v !== undefined && v !== false && v !== 0n;
    detail = typeof v === "object" && v !== null ? (v.detail ?? "") : String(v);
  } catch (e) {
    detail = String(e?.message ?? e).slice(0, 140);
  }
  const r = { route: name, ok, ms: Math.round(performance.now() - t0), detail: String(detail).slice(0, 140) };
  rows.push(r);
  console.log(`${ok ? "PASS" : "FAIL"} ${String(r.ms).padStart(6)} ms  ${name}  ${r.detail}`);
  return r;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Each RPC node alone: block number + one starknet_call (STRK balance_of a known account).
const NODES = ["https://starknet-rpc.publicnode.com", "https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo", "https://api.zan.top/public/starknet-mainnet/rpc/v0_10", "https://starknet.api.onfinality.io/public"];
const sel = rpc.selector("balance_of");
for (const url of NODES) {
  await time(`rpc ${new URL(url).host} call`, async () => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_call", params: { request: { contract_address: C.STRK.address, entry_point_selector: sel, calldata: [swap.QUOTE_TAKER] }, block_id: "latest" } }), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`rpc ${j.error.code} ${j.error.message}`);
    return { detail: `balance ${BigInt(j.result[0]) / 10n ** 18n} STRK` };
  });
}

// 2. External APIs alone.
await time("api AVNU quotes STRK->USDC 100", async () => {
  const q = new URLSearchParams({ sellTokenAddress: C.STRK.address, buyTokenAddress: C.USDC.address, sellAmount: "0x" + (100n * 10n ** 18n).toString(16), size: "1" });
  const r = await fetch(`${AVNU_API}/swap/v3/quotes?${q}`, { signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  return { detail: `out ${Number(j[0]?.buyAmount ?? 0) / 1e6} USDC` };
});
await time("api Ekubo quoter STRK->USDC 100", async () => {
  const r = await fetch(`https://prod-api-quoter.ekubo.org/23448594291968334/${100n * 10n ** 18n}/${C.STRK.address}/${C.USDC.address}`, { signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  return { detail: `out ${Number(j.total_calculated ?? j.total ?? 0) / 1e6} USDC` };
});
await time("api Ekubo pair index STRK/USDC", async () => {
  const [a, b] = [C.STRK.address, C.USDC.address].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
  const r = await fetch(`https://prod-api.ekubo.org/pair/23448594291968334/${a}/${b}/pools`, { signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  return { detail: `${(j.topPools ?? []).length} pools` };
});

// 3. Tokens: majors, $STARKPAD, our launches (pool + curve) when the registry answers in time.
const tokens = [
  { symbol: "STARKPAD", address: STARKPAD_TOKEN },
  { symbol: "ETH", address: C.ETH.address },
  { symbol: "USDC", address: C.USDC.address },
  { symbol: "USDT", address: C.USDT.address },
  { symbol: "WBTC", address: C.WBTC.address },
];
try {
  const L = await import(WEB + "lib/server/starknet/launches.ts");
  const ls = await Promise.race([L.listLaunches(6), sleep(12_000).then(() => [])]);
  for (const l of ls.slice(0, 3)) tokens.push({ symbol: l.symbol ?? "launch", address: l.token, launch: true });
} catch (e) { console.log("launch registry not readable here:", String(e?.message ?? e).slice(0, 100)); }
try {
  const CV = await import(WEB + "lib/server/starknet/curve.ts");
  const idx = await Promise.race([CV.curveIndex(), sleep(15_000).then(() => [])]);
  for (const c of idx.slice(0, 3)) tokens.push({ symbol: c.symbol ?? "curve", address: c.token, curve: true });
} catch (e) { console.log("curve index not readable here:", String(e?.message ?? e).slice(0, 100)); }
console.log("tokens:", tokens.map((t) => t.symbol + (t.launch ? "(launch)" : t.curve ? "(curve)" : "")).join(", "));

// 4. Every token vs STRK, both directions, small + large, per venue (planner `only`), the full planner, the
//    StarkPad Router plan and Ekubo's split. Paced (AVNU breaker + public RPC quotas).
const plain = (raw, d) => { const v = BigInt(raw), b = 10n ** BigInt(d), f = (v % b).toString().padStart(d, "0").slice(0, 6).replace(/0+$/, ""); return `${v / b}${f ? "." + f : ""}`; };
const human = (raw, d) => (Number(BigInt(raw)) / 10 ** d).toPrecision(6);
const SIZES = { STRK: ["5", "5000"], ETH: ["0.002", "2"], USDC: ["2", "2000"], USDT: ["2", "2000"], WBTC: ["0.00005", "0.05"] };
for (const t of tokens) {
  const strkSizes = ["5", "5000"];
  const sellSizes = SIZES[t.symbol] ?? null; // a meme: size from the STRK it would buy
  for (const dir of ["buy", "sell"]) {
    for (let i = 0; i < 2; i++) {
      let sell = C.STRK.address, buy = t.address, amount = strkSizes[i];
      if (dir === "sell") {
        sell = t.address; buy = C.STRK.address;
        if (sellSizes) amount = sellSizes[i];
        else {
          // the amount 5 / 5000 STRK buys, so the sell is the matching size
          const p = await swap.planSwap({ taker: swap.QUOTE_TAKER, sell: C.STRK.address, buy: t.address, amount: strkSizes[i], quoteOnly: true }).catch(() => null);
          if (!p) { rows.push({ route: `${t.symbol} sell ${["small", "large"][i]} (no buy quote to size it)`, ok: false, ms: 0, detail: "skipped" }); continue; }
          amount = plain((BigInt(p.buy.expected) * 9n) / 10n, p.buy.decimals);
        }
      }
      const tag = `${t.symbol} ${dir} ${["small", "large"][i]} (${amount})`;
      const show = (p) => ({ detail: `${p.route}${p.routeLabel ? "/" + p.routeLabel : ""} out ${human(p.buy.expected, p.buy.decimals)} ${p.buy.symbol} impact ${p.priceImpactPct ?? "?"}% alts ${p.alternatives.map((a) => a.route + ":" + (a.out === "0" ? "0" : "y")).join(",")}` });
      await time(`plan all  ${tag}`, async () => show(await swap.planSwap({ taker: swap.QUOTE_TAKER, sell, buy, amount, quoteOnly: true })));
      await time(`only avnu ${tag}`, async () => show(await swap.planSwap({ taker: swap.QUOTE_TAKER, sell, buy, amount, quoteOnly: true }, { only: "avnu" })));
      await time(`only ekubo ${tag}`, async () => show(await swap.planSwap({ taker: swap.QUOTE_TAKER, sell, buy, amount, quoteOnly: true }, { only: "ekubo" })));
      const dec = sell === C.STRK.address ? 18 : (await tokenMeta(sell)).decimals;
      const raw = decimalToRaw(amount, dec);
      await time(`router    ${tag}`, async () => { const r = await agg.planRoute(sell, buy, raw, process.env.STARKPAD_ROUTER, { allowSingleAggregator: true }); return r ? { detail: `${r.label} out ${r.expected}` } : null; }, 10_000);
      await time(`ekubo-split ${tag}`, async () => { const r = await agg.ekuboRouted(sell, buy, raw); return r ? { detail: `${r.label} out ${r.expected}` } : null; }, 10_000);
      await sleep(600);
    }
  }
}

// 4b. Curve tokens: the state the curve trade panel quotes from (pad reads), and a local buy/sell quote on it.
for (const t of tokens.filter((x) => x.curve)) {
  await time(`curve state ${t.symbol}`, async () => {
    const CV = await import(WEB + "lib/server/starknet/curve.ts");
    const Q = await import(WEB + "lib/starknet/curveQuote.ts");
    const r = await CV.readCurve(t.address);
    if (!r) return null;
    const c = r.curve;
    const tokens5 = Q.tokensForInput(BigInt(c.virtualQuoteReserves), BigInt(c.virtualTokenReserves), 5n * 10n ** 18n);
    const back = Q.sellGross(BigInt(c.virtualQuoteReserves), BigInt(c.virtualTokenReserves), tokens5);
    const d = (await tokenMeta(t.address)).decimals;
    return { detail: `migrated=${c.migrated} 5 STRK -> ${plain(tokens5, d)} ${t.symbol} (before fees), sells back ${plain(back, 18)} STRK` };
  });
}

// 5. A full (simulated) plan: the dry run of the exact transaction for an account holding STRK (STARKPad's public
//    fee recipient; QUOTE_TAKER is an old account class the dry run can't validate, and holds 2 STRK).
const SIM_TAKER = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
await time("simulate STRK->USDC 5 (full dry run)", async () => {
  const p = await swap.planSwap({ taker: SIM_TAKER, sell: C.STRK.address, buy: C.USDC.address, amount: "5" });
  return { detail: `${p.route} simulated=${p.simulated} out ${human(p.buy.expected, 6)} min ${human(p.buy.minimum, 6)}` };
}, 20_000);
await time("simulate STRK->STARKPAD 5 (full dry run)", async () => {
  const p = await swap.planSwap({ taker: SIM_TAKER, sell: C.STRK.address, buy: STARKPAD_TOKEN, amount: "5" });
  return { detail: `${p.route} simulated=${p.simulated} out ${human(p.buy.expected, p.buy.decimals)}` };
}, 20_000);

// 6. The live site, gently (2 requests, 2 s apart).
if (site) {
  await time("site starkpad.fun GET /", async () => { const r = await fetch("https://starkpad.fun/", { signal: AbortSignal.timeout(10_000) }); return r.ok ? { detail: `HTTP ${r.status}` } : null; });
  await sleep(2_000);
  await time("site POST /api/starknet/swap quote STRK->USDC 5", async () => {
    const r = await fetch("https://starkpad.fun/launchpad/api/starknet/swap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taker: swap.QUOTE_TAKER, sell: C.STRK.address, buy: C.USDC.address, amount: "5", quoteOnly: true }), signal: AbortSignal.timeout(10_000) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { detail: `${j.route} out ${j.buy ? human(j.buy.expected, 6) : "?"}` } : (() => { throw new Error(`HTTP ${r.status} ${j.error ?? ""}`); })();
  });
}

const pass = rows.filter((r) => r.ok).length;
console.log(`\n${pass}/${rows.length} passed`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), rows }, null, 1));
process.exit(0);
