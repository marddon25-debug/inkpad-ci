// StarkPad Router vs Ekubo's own quoter vs AVNU, on live mainnet quotes (read-only, nothing sent).
//   node scripts/starknet-router-bench.mjs [--json out.json]
// Each row is quoted at the same moment by all three. Ours is the planner's expected output (its
// paths quoted at their exact amounts on chain); Ekubo's is prod-api-quoter's total_calculated
// (its own split routing over Ekubo pools); AVNU's is /swap/v3/quotes buyAmount (net of its fee).
// No platform fee on any of the three.
import { register, registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { planRoute } = await import("../lib/server/starknet/aggregator.ts");

const T = {
  STRK: ["0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", 18],
  ETH: ["0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", 18],
  USDC: ["0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", 6],
  "USDC.e": ["0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", 6],
  USDT: ["0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", 6],
  WBTC: ["0x03fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac", 8],
};
// A stand-in taker for AVNU's quote (quotes do not depend on it; nothing is built for it).
const TAKER = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const ROWS = [
  ["STRK", "USDC", [100, 5_000, 50_000, 500_000]],
  ["USDC", "STRK", [10, 1_000, 20_000]],
  ["STRK", "ETH", [1_000, 50_000, 300_000]],
  ["ETH", "USDC", [0.1, 5, 40]],
  ["ETH", "USDC.e", [1, 10, 40]],
  ["USDC.e", "ETH", [1_000, 30_000]],
  ["ETH", "STRK", [1, 20]],
  ["WBTC", "USDC", [0.01, 0.5]],
  ["USDC", "USDT", [1_000, 50_000]],
];

const raw = (x, d) => BigInt(Math.round(x * 1e6)) * 10n ** BigInt(d) / 1_000_000n;
async function ekubo(sell, buy, amount) {
  const r = await fetch(`https://prod-api-quoter.ekubo.org/23448594291968334/${amount}/${sell}/${buy}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  return j?.total_calculated ? BigInt(j.total_calculated) : 0n;
}
async function avnu(sell, buy, amount) {
  const q = new URLSearchParams({ sellTokenAddress: sell, buyTokenAddress: buy, sellAmount: "0x" + amount.toString(16), takerAddress: TAKER, size: "1" });
  const r = await fetch(`https://starknet.api.avnu.fi/swap/v3/quotes?${q}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  return Array.isArray(j) && j[0]?.buyAmount ? BigInt(j[0].buyAmount) : 0n;
}
const bps = (a, b) => (b > 0n ? Number(((a - b) * 1_000_000n) / b) / 100 : null);

const out = [];
for (const [s, b, sizes] of ROWS) {
  for (const size of sizes) {
    const [sell, sd] = T[s], [buy, bd] = T[b];
    const amount = raw(size, sd);
    const t0 = Date.now();
    const [plan, ek, av] = await Promise.all([planRoute(sell, buy, amount, TAKER, { allowSingleAggregator: true }).catch((e) => ({ error: e.message })), ekubo(sell, buy, amount), avnu(sell, buy, amount)]);
    const ms = Date.now() - t0;
    const ours = plan?.expected ?? 0n;
    const row = { pair: `${s}→${b}`, size, ours: String(ours), ekubo: String(ek), avnu: String(av), vsEkuboBps: bps(ours, ek), vsAvnuBps: bps(ours, av), route: plan?.label ?? plan?.error ?? "no route", ms };
    out.push(row);
    const f = (x) => (x === null ? "   n/a" : (x >= 0 ? "+" : "") + x.toFixed(1)).padStart(8);
    console.log(`${row.pair.padEnd(13)} ${String(size).padStart(8)}  vsEkubo ${f(row.vsEkuboBps)} bps  vsAVNU ${f(row.vsAvnuBps)} bps  ${(ms / 1000).toFixed(1)}s  ${row.route}`);
    await new Promise((r) => setTimeout(r, 1500)); // AVNU throttles bursts
  }
}
const j = process.argv.indexOf("--json");
if (j > 0) writeFileSync(process.argv[j + 1], JSON.stringify({ at: new Date().toISOString(), rows: out }, null, 1));
