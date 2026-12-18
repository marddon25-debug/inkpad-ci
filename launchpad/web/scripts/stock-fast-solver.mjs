// STARKPad stocks fast lane (design S v2): THE SOLVER PROCESS. Fills fast-lane buys and sells from the solver's own
// float; the user's funds wait in the Starknet escrow until the fill, or go back by themselves after the deadline.
//
//   cd launchpad/web && node --experimental-strip-types scripts/stock-fast-solver.mjs
//   ... --status          print the heartbeat, the watchdog row and the kill switch, then exit
//   ... --kill "reason"   set the kill switch (no new orders are accepted; orders that already have a purchase still
//                         finish or unwind), then exit
//   ... --resume          OWNER ONLY: clear the kill switch, then exit (the solver and the watchdog never clear it)
//
// Same environment and working directory as the web process (same store). Logic: lib/server/starknet/stockFastWorker.ts
// (runSolver) around lib/server/starknet/stockFastSolver.ts (the state machine).
// Env (names only): STARKNET_STOCK_FAST=1, NEXT_PUBLIC_STARKNET_STOCKS_FAST=1, STARKNET_STOCK_ROUTE_B=1,
//   STOCK_FAST_SN_ACCOUNT, STOCK_FAST_SN_KEY, STOCK_FAST_RH_KEY, STOCK_FAST_QUOTE_KEY, STOCK_FAST_KILL (1 = accept
//   nothing), STOCK_FAST_KILL_FILE (default .data/stock-fast.KILL), STOCK_FAST_JOURNAL (default
//   .data/stock-fast-journal.jsonl), STOCK_FAST_EXECUTE_TRANSFERS (1 = rebalances and gas refills may be executed;
//   default off: they are only planned and logged), STOCK_ROUTE_B_RH_RPC, KV_REST_API_URL / KV_REST_API_TOKEN or LOCAL_KV.
// Stop: SIGTERM or SIGINT (it finishes the pass, releases its lease and writes a last heartbeat).
// A second instance exits at once with code 3 while the first holds the lease.
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const arg = process.argv[2];
const S = await import("../lib/server/starknet/stockFastStore.ts");
if (arg === "--status") {
  const [beat, watch, kill] = await Promise.all([S.kvFastStore.get(S.K.beat), S.kvFastStore.get(S.K.watch), S.readKill(S.kvFastStore)]);
  const age = (r) => (!r.read ? "-" : r.v ? { ageS: Math.round((Date.now() - r.v.at) / 1000), ...r.v } : null);
  console.log(JSON.stringify({ heartbeat: age(beat), watchdog: age(watch), kill: !kill.read ? "-" : kill.v }, null, 2));
  process.exit(0);
}
if (arg === "--kill") { await S.setKill(S.kvFastStore, process.argv[3] || "stopped by hand", "owner"); console.log("kill switch set: no new fast orders are accepted until --resume"); process.exit(0); }
if (arg === "--resume") { await S.clearKillByOwner(S.kvFastStore); console.log("kill switch cleared"); process.exit(0); }
if (arg) { console.error(`unknown argument ${arg}`); process.exit(2); }

const W = await import("../lib/server/starknet/stockFastWorker.ts");
const L = await import("../lib/server/starknet/stockFastLive.ts");
let deps;
try {
  const journal = L.journalWriter();
  deps = await W.liveWorkerDeps((row) => { journal(row); console.log(JSON.stringify(row)); });
} catch (e) { console.error(String(e?.message ?? e)); process.exit(1); }
const ac = new AbortController();
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { deps.log({ ev: "signal", sig }); ac.abort(); });
const out = await W.runSolver(deps, ac.signal);
process.exit(out === "stopped" ? 0 : 3);
