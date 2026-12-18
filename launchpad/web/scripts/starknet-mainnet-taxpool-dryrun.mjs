// Opt-in (not in npm test): a taxed launch planned and DRY-RUN against Starknet MAINNET (nothing is
// sent): the plan's pool key must carry the live tax-pool extension, and the simulation must show
// the extension recording the launch position that the locker registers.
//   node --conditions=react-server scripts/starknet-mainnet-taxpool-dryrun.mjs
import { register } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
// .env.local's KV is PRODUCTION: never touch it from a script.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
delete process.env.STARKNET_RPC_URL;
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const { V2 } = await import(`${WEB}/lib/starknet/v2.ts`);
const { hash } = await import("starknet");
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n} ${ok ? "" : x}`); };
const creator = SW.QUOTE_TAKER;
for (const [kind, taxPct] of [["utility", 6], ["meme", 2], ["meme", 0]]) {
  const plan = await L.planLaunch({ creator, name: `Dry ${kind} ${taxPct}`, symbol: "DRY", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, protection: "standard", kind, taxPct });
  const ext = BigInt(plan.price.key.extension);
  check(`[${kind} ${taxPct}%] pool extension = ${taxPct ? "the tax pool" : "none"}`, taxPct ? ext === BigInt(V2.taxPool) : ext === 0n, plan.price.key.extension);
  check(`[${kind} ${taxPct}%] mainnet dry run passes (incl. the launch checks)`, plan.sim.ok && plan.sim.simulated, plan.sim.revertReason);
  if (taxPct) {
    const s = await SIM.simulateCalls(creator, plan.calls);
    const lp = s.events.find((e) => BigInt(e.from) === BigInt(V2.taxPool) && BigInt(e.keys[0]) === BigInt(hash.getSelectorFromName("LaunchPosition")));
    check(`[${kind} ${taxPct}%] the extension records the position the locker registers`, lp && BigInt(lp.data[2]) === BigInt(plan.nftId), JSON.stringify(lp?.data ?? null));
  }
}
console.log(`\n${out.filter((x) => !x).length} failed of ${out.length}`);
process.exit(out.every(Boolean) ? 0 : 1);
