// StarkPad Router on MAINNET, dry runs only (starknet_simulateTransactions, nothing sent): the full
// swap planner (lib/server/starknet/swap.ts planSwap) with STARKPAD_ROUTER set, from a large
// existing account, so every route — AVNU, Ekubo direct, the router — is SIMULATED and compared.
//   STARKPAD_ROUTER=0x… node --conditions=react-server scripts/starknet-router-dryrun.mjs [taker]
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
if (!process.env.STARKPAD_ROUTER) throw new Error("set STARKPAD_ROUTER");
delete process.env.STARKPAD_FEE_RECIPIENT; // compare routes without STARKPad's fee
const { planSwap, QUOTE_TAKER } = await import("../lib/server/starknet/swap.ts");
const taker = process.argv[2] ?? QUOTE_TAKER;
const T = { STRK: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", ETH: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", USDC: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", "USDC.e": "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8" };
const ROWS = (process.env.ROWS ?? "STRK:USDC:1000,STRK:USDC:50000,STRK:ETH:20000,ETH:USDC:1,ETH:USDC.e:2,USDC:STRK:500").split(",").map((r) => r.split(":"));
for (const [s, b, amt] of ROWS) {
  const t0 = Date.now();
  try {
    const p = await planSwap({ taker, sell: T[s], buy: T[b], amount: amt, slippageBps: 100 });
    const alts = p.alternatives.map((a) => `${a.route}=${a.out}`).join("  ");
    const best = BigInt(p.buy.expected);
    const others = p.alternatives.filter((a) => a.route !== "router").map((a) => BigInt(a.out));
    const router = p.alternatives.find((a) => a.route === "router");
    const bestOther = others.length ? others.reduce((m, x) => (x > m ? x : m)) : 0n;
    const edge = router && bestOther > 0n ? Number(((BigInt(router.out) - bestOther) * 1_000_000n) / bestOther) / 100 : null;
    console.log(`${s}→${b} ${amt}: chose ${p.route}${p.routeLabel ? ` (${p.routeLabel})` : ""} simulated=${p.simulated} out=${best} | ${alts} | router vs best other: ${edge === null ? "n/a" : (edge >= 0 ? "+" : "") + edge.toFixed(1) + " bps"} | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    console.log(`${s}→${b} ${amt}: ERROR ${e.message}`);
  }
}
