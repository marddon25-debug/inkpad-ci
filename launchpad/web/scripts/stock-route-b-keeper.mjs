// STARKPad stock route B: THE KEEPER PROCESS (web audit M9). The order loop with no page open: fills, refunds, returns,
// sweeps, flushes and both self-relays for every pending order, from one long-running process.
//
//   cd launchpad/web && node --experimental-strip-types scripts/stock-route-b-keeper.mjs
//   ... --status          print the heartbeat, the kill switch, the order hold and the guard's lastExpect /
//                         reserveOpen / expectFloor (read on chain), then exit
//   ... --kill "reason"   set the store kill switch (the running keeper stops sending within one pass), then exit
//   ... --resume          clear the store kill switch, then exit
//
// It must run with the SAME environment and working directory as the web process (same store: KV_REST_API_URL /
// KV_REST_API_TOKEN, or LOCAL_KV=1 and launchpad/web as the working directory), because it coexists with it through
// the store's leases. Logic: lib/server/starknet/stockRouteBWorker.ts (runKeeper).
// Env (names only): STARKNET_STOCK_ROUTE_B=1, STOCK_ROUTE_B_ROLE=keeper, STOCK_ROUTE_B_KEEPER_KEY,
//   MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET, MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET, STOCK_ROUTE_B_RH_RPC,
//   STOCK_ROUTE_B_KEEPER_KILL (1 = send nothing), STOCK_ROUTE_B_KILL_FILE (default .data/stock-route-b.KILL),
//   STOCK_ROUTE_B_EXTENDED_HOURS (1 = fill outside the regular US session). Give the web process STOCK_ROUTE_B_ROLE=web.
// Stop: SIGTERM or SIGINT (it finishes the pass, releases its lease and writes a last heartbeat).
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const arg = process.argv[2];
const G = await import("../lib/server/starknet/stockRouteBGuard.ts");
if (arg === "--status") {
  const [beat, kill, hold] = await Promise.all([G.readBeat(), G.readKill(), G.readHold()]);
  const b = beat.v;
  // audit round 3: the guard's reserve state, read from the chain (lastExpect, reserveOpen, expectFloor)
  const guard = await (await import("../lib/server/starknet/stockRouteB.ts")).routeBGuardStatus().catch((e) => ({ error: String(e?.message ?? e) }));
  console.log(JSON.stringify({
    guard,
    heartbeat: !beat.read ? "-" : b ? { ageS: Math.round((Date.now() - b.at) / 1000), by: b.by, pass: b.pass, pending: b.pending ?? "-", ethWei: b.ethWei ?? "-", strkRaw: b.strkRaw ?? "-", killed: b.killed, backoffMs: b.backoffMs } : null,
    kill: !kill.read ? "-" : kill.v, hold: !hold.read ? "-" : hold.v,
  }, null, 2));
  process.exit(0);
}
if (arg === "--kill" || arg === "--resume") {
  await G.setKill(arg === "--kill" ? (process.argv[3] || "stopped by hand") : null);
  console.log(arg === "--kill" ? "kill switch set: the keeper sends nothing until --resume" : "kill switch cleared");
  process.exit(0);
}
if (arg) { console.error(`unknown argument ${arg}`); process.exit(2); }

const W = await import("../lib/server/starknet/stockRouteBWorker.ts");
let deps;
try { deps = W.liveKeeperDeps(); } catch (e) { console.error(String(e?.message ?? e)); process.exit(1); }
const ac = new AbortController();
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { deps.log(`${sig}: stopping`); ac.abort(); });
const out = await W.runKeeper(deps, ac.signal);
process.exit(out === "stopped" ? 0 : 3);
