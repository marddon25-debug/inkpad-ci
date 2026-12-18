// Opt-in (network, not in npm test): STARKPad's SWAP fee on every route, checked on REAL Starknet
// mainnet dry runs (starknet_simulateTransactions, signature and fee skipped: nothing is signed or
// sent). For each pair x route (Ekubo direct / multihop, AVNU) the planner's own calls are dry-run
// from a real holder and the raw Transfer events must show:
//   - the fee wallet gets exactly bps of the input (Ekubo), or for AVNU of the side its exchange
//     charges (the pair's higher-weight token, read on chain: input or gross output), and nothing
//     else (never twice, never in the other token, never skipped, 0 only when it rounds down);
//   - the user pays exactly the amount and gets at least `minimum`, and the chain enforces it;
//   - the review numbers (fee amount, expected, USD, impact) match the fill; the quote-only path
//     (no wallet) shows the same fee and a minimum the real fill clears;
//   - verifyAvnu keeps accepting our fee settings and rejects tampered ones.
//   node scripts/starknet-swap-fees.mjs            (all cases)
//   ONLY=STARKPAD node scripts/starknet-swap-fees.mjs   (cases whose label contains it)
import { register, registerHooks } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (spec === "next/server") return next("next/server.js", ctx);
    return next(spec, ctx);
  },
});
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
// .env.local's KV is PRODUCTION: never touch it. Mainnet RPC only (no fork).
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
delete process.env.STARKNET_RPC_URL;
delete process.env.STARKPAD_FEE_BPS;
const FEE = process.env.FEE_WALLET ?? "0x05ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5ee5e";
process.env.STARKPAD_FEE_RECIPIENT = FEE; // fee ON, as in production
const REGISTRY = process.env.REGISTRY ?? "https://starkpad.fun/launchpad/api/starknet/launches";

// The launch registry, seeded into a throwaway file store so getLaunch answers as in production.
const tmp = mkdtempSync(path.join(os.tmpdir(), "swapfees-"));
mkdirSync(path.join(tmp, ".data"));
const reg = await fetch(REGISTRY).then((r) => r.json());
for (const l of reg.launches ?? []) writeFileSync(path.join(tmp, ".data", `starknet:launch:v2:${l.token}.json`), JSON.stringify(l));
writeFileSync(path.join(tmp, ".data", "starknet:launches:index:v2.json"), JSON.stringify((reg.launches ?? []).map((l) => ({ token: l.token, symbol: l.symbol, name: l.name, createdAt: l.createdAt ?? 0 }))));
process.chdir(tmp);
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const P = await import(`${WEB}/lib/server/starknet/prices.ts`);
const A = await import(`${WEB}/lib/starknet/avnu.ts`);
const F = await import(`${WEB}/lib/server/starknet/fees.ts`);
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);

if (F.feeConfig().bps !== 100 || !E.sameAddress(F.feeConfig().starknet, FEE)) throw new Error(`fee config not on: ${JSON.stringify(F.feeConfig())}`);
// The SWAP rate: the app fee (0.3%, lib/appFee.ts), not the bridge / launch rate.
const BPS = F.swapFeeBps();
if (BPS !== 30) throw new Error(`swap fee rate ${BPS}, expected the app's 30 bps`);
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const launch = (sym) => reg.launches.find((l) => l.symbol === sym);
const TOK = {
  STRK: C.STRK, USDC: C.USDC, ETH: C.ETH, WBTC: C.WBTC,
  STARKPAD: { address: pad("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"), symbol: "STARKPAD", decimals: 18 },
  SHIELDEDCAT: { address: pad("0x00d7ae4a00b27ec15c40b399293e198b26ad0cf60600c3be197dfeddc777c4ea"), symbol: "SHIELDEDCAT", decimals: 18 }, // Launchy, ZEC-paired
  ...(launch("JOB") ? { JOB: { address: pad(launch("JOB").token), symbol: "JOB", decimals: 18 } } : {}), // a STARKPad v2 launch with a creator tax
};
const TRANSFER = BigInt(R.selector("Transfer"));

/** Every ERC-20 Transfer in a dry run (both layouts), in order. */
function transfers(events) {
  const out = [];
  for (const e of events) {
    if (!e.keys.length || BigInt(e.keys[0]) !== TRANSFER) continue;
    let f;
    if (e.keys.length === 3 && e.data.length === 2) f = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) f = e.data;
    else continue;
    out.push({ token: pad(e.from), from: pad(f[0]), to: pad(f[1]), amount: BigInt(f[2]) + (BigInt(f[3]) << 128n) });
  }
  return out;
}
/** AVNU's exchange takes its fees in the token with the higher weight (get_token_fee_config). */
const weights = new Map();
const weight = async (t) => weights.get(t) ?? weights.set(t, Number(BigInt((await R.snCall(A.AVNU_EXCHANGE, "get_token_fee_config", [t]))[0]))).get(t);
const balanceOf = (t, who) => R.snCall(t, "balance_of", [who]).then((x) => E.fromU256(x[0], x[1] ?? "0x0")).catch(() => 0n);

/** A real mainnet ACCOUNT holding at least `min` of a token: the stand-in, else recent receivers. */
const holders = new Map();
async function holder(t, min) {
  const key = `${t.address}:${min}`;
  if (holders.has(key)) return holders.get(key);
  // An account that holds it AND executes (multisigs / session accounts fail even a skipped-validation run).
  const tryAcct = async (a) => (await balanceOf(t.address, a)) >= min && ((await R.snNonce(a).catch(() => 0n)) ?? 0n) > 0n
    && (await SIM.simulateCalls(a, [{ contract_address: t.address, entry_point: "transfer", calldata: [a, ...E.u256(1n)] }]).catch(() => ({ ok: false }))).ok;
  if (await tryAcct(SW.QUOTE_TAKER)) return holders.set(key, SW.QUOTE_TAKER).get(key);
  const head = Number(await R.snRpc("starknet_blockNumber", []));
  const seen = new Set();
  let token;
  for (let page = 0; page < 8; page++) {
    const r = await R.snRpc("starknet_getEvents", { filter: { from_block: { block_number: Math.max(0, head - 400_000) }, to_block: "latest", address: t.address, keys: [[pad(TRANSFER)]], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) } });
    const tos = transfers(r.events.map((e) => ({ ...e, from: t.address }))).map((x) => x.to).reverse();
    for (const a of tos) {
      if (seen.has(a) || seen.size > 120) continue;
      seen.add(a);
      if (await tryAcct(a)) return holders.set(key, a).get(key);
    }
    if (!r.continuation_token) break;
    token = r.continuation_token;
  }
  return holders.set(key, null).get(key);
}

const rows = [];
let fails = 0;
const fmt = (x) => String(x);
function row(r) {
  rows.push(r);
  if (r.verdict !== "PASS" && r.verdict !== "n/a") fails++;
  console.log(`${r.verdict.padEnd(4)} ${r.label.padEnd(34)} ${r.route.padEnd(13)} fee exp ${fmt(r.feeExp).padStart(26)} sim ${fmt(r.feeSim).padStart(26)} ${r.feeTok.padEnd(11)} got ${fmt(r.got).padStart(26)} min ${fmt(r.min).padStart(26)} ${r.note ?? ""}`);
}

/** One pair on one route: plan, dry-run the plan's own calls, check the fee and the review. */
async function run(label, sellK, buyK, amountOf, only) {
  const sell = TOK[sellK], buy = TOK[buyK];
  const base = { label, route: only ?? "auto", feeExp: "-", feeSim: "-", feeTok: "-", got: "-", min: "-" };
  const amountStr = typeof amountOf === "string" ? amountOf : null;
  const minHeld = amountStr ? L.decimalToRaw(amountStr, sell.decimals) : 1n;
  const taker = await holder(sell, minHeld);
  if (!taker) return row({ ...base, verdict: "n/a", note: `no account holding ${amountStr ?? "any"} ${sellK}` });
  const amount = amountStr ?? (await amountOf(taker, sell));
  let plan;
  try {
    plan = await SW.planSwap({ taker, sell: sell.address, buy: buy.address, amount, slippageBps: 100 }, only ? { only } : {});
  } catch (e) {
    return row({ ...base, verdict: only ? "n/a" : "FAIL", note: `plan: ${e.message}` });
  }
  const route = `${plan.route}${plan.route === "ekubo" ? (plan.calls.some((c) => c.entry_point === "multihop_swap") ? "-multihop" : "-direct") : ""}`;
  const amountIn = BigInt(plan.sell.amount);
  const s = await SIM.simulateCalls(taker, plan.calls);
  if (!s.ok) return row({ ...base, route, verdict: "FAIL", note: `dry run reverted: ${s.revertReason}` });
  const tr = transfers(s.events);
  const toFee = tr.filter((x) => E.sameAddress(x.to, FEE) && x.amount > 0n); // a 0 transfer charges nothing
  let feeTok, feeExp;
  // Ekubo direct and Ekubo split (the StarkPad Router session's route) charge 1% of the input.
  if (plan.route === "ekubo" || plan.route === "ekubo-split") [feeTok, feeExp] = [sell, F.feeOf(amountIn, BPS)];
  else {
    const [ws, wb] = [await weight(sell.address), await weight(buy.address)];
    const gross = tr.filter((x) => x.token === pad(buy.address) && E.sameAddress(x.from, A.AVNU_EXCHANGE)).reduce((a, x) => a + x.amount, 0n);
    // A tie (equal weights): whichever side it charged, it must be exactly bps of that side.
    const onIn = ws > wb || (ws === wb && toFee.some((x) => x.token === pad(sell.address)));
    [feeTok, feeExp] = onIn ? [sell, F.feeOf(amountIn, BPS)] : [buy, F.feeOf(gross, BPS)];
  }
  const feeSim = toFee.filter((x) => x.token === pad(feeTok.address)).reduce((a, x) => a + x.amount, 0n);
  const d = SIM.tokenDeltas(s.events, taker);
  const got = d.get(pad(buy.address)) ?? 0n;
  const paid = -(d.get(pad(sell.address)) ?? 0n);
  const min = BigInt(plan.buy.minimum);
  const notes = [];
  const warns = [];
  const bad = (cond, m) => { if (cond) notes.push(m); };
  bad(feeSim !== feeExp, `fee ${feeSim} != ${feeExp}`);
  bad(toFee.some((x) => x.token !== pad(feeTok.address)), `fee also taken in ${toFee.filter((x) => x.token !== pad(feeTok.address)).map((x) => x.token.slice(0, 10)).join(",")}`);
  bad(toFee.length > (feeExp > 0n ? 1 : 0), `${toFee.length} transfers to the fee wallet`);
  const side = feeTok === sell ? "input" : "output";
  bad(plan.platformFee?.bps !== BPS || (feeExp > 0n && plan.platformFee?.on !== side), `platformFee ${JSON.stringify(plan.platformFee)} vs ${side}`);
  // The review's fee amount is the planner's own dry run (same block or the one before it).
  const rev = BigInt(plan.platformFee?.amount ?? -1);
  bad(plan.route === "ekubo" || plan.route === "ekubo-split" ? rev !== feeExp : rev < (feeExp * 995n) / 1000n || rev > (feeExp * 1005n) / 1000n + 1n, `review fee ${rev} vs ${feeExp}`);
  bad(paid !== amountIn, `paid ${paid} != ${amountIn}`);
  bad(got < min, `got ${got} < minimum ${min}`);
  const exp = BigInt(plan.buy.expected);
  bad(got * 1000n < exp * 997n || got * 1000n > exp * 1003n, `fill ${got} vs review expected ${exp}`);
  // USD and impact: both from the fill, impact net of STARKPad's own fee.
  const units = (raw, dd) => Number(raw) / 10 ** dd;
  const core = (t) => C.CORE_TOKENS.some((c) => E.sameAddress(c.address, t.address));
  if (core(sell) && core(buy) && plan.buyUsd) {
    const px = await P.quoteUsd(buy.address, buy.decimals);
    bad(Math.abs(plan.buyUsd / (units(exp, buy.decimals) * px) - 1) > 0.01, `buyUsd ${plan.buyUsd} vs fill x price`);
  } else if (plan.sellUsd && plan.buyUsd && plan.priceImpactPct !== null) {
    // (USD values are at the mid price: the path's pool fees show in them, beside impact and our fee)
    const want = (1 - plan.priceImpactPct / 100) * (1 - BPS / 10_000) * (1 - (plan.poolFeesPct ?? 0) / 100);
    bad(Math.abs(plan.buyUsd / plan.sellUsd - want) > 0.004, `USD out/in ${(plan.buyUsd / plan.sellUsd).toFixed(4)} vs (1-impact)(1-fee)(1-pool fees) ${want.toFixed(4)}`);
  }
  // The chain enforces the minimum: one unit more than the fill reverts.
  if (got > 0n) {
    const tight = (m) => plan.route === "avnu" ? SW.withAvnuMinimum(plan.calls, m) : plan.calls.map((c) => (c.entry_point === "clear_minimum_to_recipient" ? { ...c, calldata: [c.calldata[0], ...E.u256(m), c.calldata[3]] } : c));
    const over = await SIM.simulateCalls(taker, tight(got + got / 200n + 1n));
    bad(over.ok, "a minimum above the fill did not revert");
  }
  // AVNU: our fee settings still pass verifyAvnu, tampered ones never.
  if (plan.route === "avnu") {
    const w = { taker, sell: sell.address, buy: buy.address, amount: amountIn, feeBps: BPS, feeRecipient: FEE };
    const mut = (k, v) => [plan.calls[0], { ...plan.calls[1], calldata: plan.calls[1].calldata.map((x, i) => (i === k ? v : x)) }];
    bad(!A.verifyAvnu(plan.calls, w), "verifyAvnu refused our own fee settings");
    bad(A.verifyAvnu(mut(10, "0x1234"), w), "verifyAvnu accepted a tampered fee recipient");
    bad(A.verifyAvnu(mut(9, "0xc8"), w), "verifyAvnu accepted a doubled integrator fee");
    bad(A.verifyAvnu(plan.calls, { ...w, feeBps: 0, feeRecipient: "" }), "verifyAvnu accepted a fee with fees off");
  }
  // Quote-only (no wallet): the same route's fee, and a minimum the real fill clears.
  const q = await SW.planSwap({ taker: SW.QUOTE_TAKER, sell: sell.address, buy: buy.address, amount, slippageBps: 100, quoteOnly: true }, { only: plan.route }).catch((e) => ({ err: e.message }));
  if (q.err) notes.push(`quote-only: ${q.err}`);
  else {
    bad(q.platformFee?.bps !== plan.platformFee.bps || (feeExp > 0n && q.platformFee?.on !== plan.platformFee.on), `quote-only fee ${JSON.stringify(q.platformFee)}`);
    const qa = BigInt(q.platformFee?.amount ?? -1);
    bad(plan.route === "ekubo" || plan.route === "ekubo-split" || side === "input" ? qa !== feeExp : qa < (feeExp * 98n) / 100n || qa > (feeExp * 102n) / 100n + 1n, `quote-only fee ${qa} vs ${feeExp}`);
    // AVNU's own quote (never signed: a connected wallet's plan is dry-run) can be optimistic on a
    // huge trade; flagged, not failed. The direct pool's quote is the router's exact answer.
    const warnOnly = plan.route === "avnu";
    const soft = (cond, m) => { if (cond) (warnOnly ? warns : notes).push(m); };
    soft(BigInt(q.buy.minimum) > got, `quote-only minimum ${q.buy.minimum} > fill ${got}`);
    soft(BigInt(q.buy.expected) * 1000n > got * 1015n, `quote-only expected ${q.buy.expected} over the fill ${got}`);
    if (plan.priceImpactPct !== null && q.priceImpactPct !== null) bad(Math.abs(plan.priceImpactPct - q.priceImpactPct) > 1, `impact ${plan.priceImpactPct}% vs quote-only ${q.priceImpactPct}%`);
  }
  row({ label, route, feeExp, feeSim, feeTok: feeTok.symbol, got, min, verdict: notes.length ? "FAIL" : "PASS", note: [`in ${amount} ${sellK}`, `impact ${plan.priceImpactPct}%`, plan.poolFee ? `pool ${plan.poolFee.pct}%/tax ${plan.poolFee.taxPct}%` : "", plan.sellUsd ? `$${plan.sellUsd.toFixed(2)}->$${(plan.buyUsd ?? 0).toFixed(2)}` : "", ...notes, ...warns.map((w) => `WARN ${w}`)].filter(Boolean).join(" | ") });
  return plan;
}

const { rawToDecimal } = await import(`${WEB}/lib/client/starknetTx.ts`);
const max = (keep = 0n) => async (taker, t) => rawToDecimal((await balanceOf(t.address, taker)) - keep, t.decimals);
const BOTH = [undefined, "ekubo", "avnu"];
const CASES = [
  ["STRK->USDC", "STRK", "USDC", "1000", BOTH],
  ["USDC->STRK", "USDC", "STRK", "100", BOTH],
  ["STRK->WBTC", "STRK", "WBTC", "1000", BOTH],
  ["WBTC->STRK", "WBTC", "STRK", "0.001", BOTH],
  ["STRK->ETH", "STRK", "ETH", "1000", BOTH],
  ["ETH->STRK", "ETH", "STRK", "0.05", BOTH],
  ["STRK->STARKPAD", "STRK", "STARKPAD", "100", BOTH],
  ["STARKPAD->STRK", "STARKPAD", "STRK", "10000", BOTH],
  ...(TOK.JOB ? [["STRK->JOB (tax launch)", "STRK", "JOB", "20", BOTH], ["JOB->STRK (tax launch)", "JOB", "STRK", "1000", BOTH]] : []),
  ["STRK->SHIELDEDCAT (ZEC)", "STRK", "SHIELDEDCAT", "100", BOTH],
  ["SHIELDEDCAT->STRK (ZEC)", "SHIELDEDCAT", "STRK", "1000", BOTH],
  ["USDC->SHIELDEDCAT (ZEC)", "USDC", "SHIELDEDCAT", "5", ["ekubo"]],
  ["dust USDC->STRK (fee 0)", "USDC", "STRK", "0.000099", BOTH],
  ["dust WBTC->STRK (fee 0)", "WBTC", "STRK", "0.00000099", BOTH],
  ["dust USDC->STRK (fee rounds to 1)", "USDC", "STRK", "0.00015", BOTH],
  ["huge STRK->USDC 2M", "STRK", "USDC", "2000000", BOTH],
  ["huge USDC->STRK 500k", "USDC", "STRK", "500000", BOTH],
  ["Max STRK->STARKPAD (keep 0.5)", "STRK", "STARKPAD", max(5n * 10n ** 17n), [undefined]],
  ["Max STARKPAD->STRK", "STARKPAD", "STRK", max(), [undefined]],
];
const only = process.env.ONLY;
for (const [label, s, b, amt, routes] of CASES) {
  if (only && !label.includes(only)) continue;
  for (const r of routes) await run(label, s, b, amt, r).catch((e) => row({ label, route: r ?? "auto", feeExp: "-", feeSim: "-", feeTok: "-", got: "-", min: "-", verdict: "FAIL", note: `threw: ${e.message}` }));
}

// Price impact on a deep pair is the market's, not STARKPad's 1%.
if (!only || "impact".includes(only)) {
  const p = await SW.planSwap({ taker: SW.QUOTE_TAKER, sell: C.STRK.address, buy: C.USDC.address, amount: "100", slippageBps: 100 });
  row({ label: "impact excl. own fee (STRK->USDC 100)", route: p.route, feeExp: "-", feeSim: "-", feeTok: "-", got: p.buy.expected, min: p.buy.minimum, verdict: p.priceImpactPct !== null && p.priceImpactPct < 0.5 ? "PASS" : "FAIL", note: `impact ${p.priceImpactPct}%` });
}
console.log(`\n${rows.filter((r) => r.verdict === "PASS").length} pass, ${fails} fail, ${rows.filter((r) => r.verdict === "n/a").length} n/a`);
process.exit(fails ? 1 : 0);
