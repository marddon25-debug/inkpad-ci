// STARKPad stock route B: THE WATCHDOG (web audit M9, Starknet audit M2, EVM audit L-1 and L-2). A second process with
// only the pause key. Once a minute: backing per ticker, validator freshness, the keeper's heartbeat and gas, stuck
// orders, rescue requests, config drift. A violation pauses the route (if the pause key is set) and alarms; see
// lib/server/starknet/stockRouteBWatch.ts for exactly what may pause and what only alarms.
//
//   cd launchpad/web && node --experimental-strip-types scripts/stock-route-b-watchdog.mjs
//   ... --once         one pass, then exit (reads, alarms and may pause exactly like a normal pass)
//   ... --status       print its last heartbeat and the order hold, then exit
//   ... --rebase       forget the recorded config baseline (the next pass records the current one, which must then
//                      be confirmed with --ack-baseline), then exit
//   ... --ack-baseline print the recorded baseline and confirm it (a person checked it against the deploy sheet);
//                      new orders stay held until this is run after a first run or a --rebase (audit round 3 R3-4)
//   ... --ack-drift    after an owner change the watchdog paged about: read the config NOW, print the differences,
//                      record it as the confirmed baseline and clear the watchdog's hold, then exit. If the change
//                      switched the keeper off, resume it with: scripts/stock-route-b-keeper.mjs --resume
//   ... --clear-hold   clear a hold this watchdog set (after a pause was checked by a person), then exit
//
// Same environment and working directory as the web process (same store). Env (names only): STARKNET_STOCK_ROUTE_B=1,
//   STOCK_ROUTE_B_PAUSER_KEY (the pauser set on SStockGuardIsm; absent = alarm only, nothing is paused),
//   STOCK_ROUTE_B_ALERT_URL (optional https webhook, POST {text}), STOCK_ROUTE_B_RH_RPC.
// It must NOT be given STOCK_ROUTE_B_KEEPER_KEY or the relayer key.
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const arg = process.argv[2];
const W = await import("../lib/server/starknet/stockRouteBWorker.ts");
const G = await import("../lib/server/starknet/stockRouteBGuard.ts");
const K = await import("../lib/server/kv.ts");
if (arg === "--status") {
  const [beat, hold] = await Promise.all([K.kvRead(G.WATCH_BEAT_KEY, null), G.readHold()]);
  console.log(JSON.stringify({ heartbeat: !beat.read ? "-" : beat.v ? { ...beat.v, ageS: Math.round((Date.now() - beat.v.at) / 1000) } : null, hold: !hold.read ? "-" : hold.v }, null, 2));
  process.exit(0);
}
if (arg === "--rebase" || arg === "--clear-hold") {
  const s = await W.loadWatchState();
  if (arg === "--rebase") s.baseline = null;
  else { s.hold = null; s.short = {}; const cur = await G.readHold(); if (cur.read && cur.v?.by === "watchdog") await G.setHold(null, "watchdog"); }
  await W.saveWatchState(s);
  console.log(arg === "--rebase" ? "baseline cleared: the next pass records the current config" : "hold cleared");
  process.exit(0);
}
if (arg === "--ack-baseline") {
  const s = await W.loadWatchState();
  if (!s.baseline) { console.error("no baseline recorded yet: start the watchdog (or --once) first"); process.exit(1); }
  console.log(JSON.stringify(s.baseline, null, 2));
  s.baselineAcked = true;
  await W.saveWatchState(s);
  console.log("baseline confirmed: the watchdog's hold for it clears on its next pass");
  process.exit(0);
}
if (arg === "--ack-drift") {
  const s = await W.loadWatchState();
  const B = await import("../lib/server/starknet/stockRouteB.ts");
  const Wt = await import("../lib/server/starknet/stockRouteBWatch.ts");
  const c = B.stockRouteBConfig();
  if (!c) { console.error("route B is not deployed (no config)"); process.exit(1); }
  const cur = await W.liveWatchIo(c).config();
  if (s.baseline) {
    const d = Wt.configDrift(s.baseline, cur);
    console.log(JSON.stringify({ widening: d.pause, held: d.hold, narrowing: d.alarm }, null, 2));
  }
  s.baseline = cur; s.baselineAcked = true; s.hold = null;
  await W.saveWatchState(s);
  const h = await G.readHold();
  if (h.read && h.v?.by === "watchdog") await G.setHold(null, "watchdog");
  console.log("the current config is now the confirmed baseline; the watchdog's hold is cleared. If the keeper was switched off: node --experimental-strip-types scripts/stock-route-b-keeper.mjs --resume");
  process.exit(0);
}
if (arg && arg !== "--once") { console.error(`unknown argument ${arg}`); process.exit(2); }

let deps;
try { deps = W.liveWatchdogDeps(); } catch (e) { console.error(String(e?.message ?? e)); process.exit(1); }
if (process.env.STOCK_ROUTE_B_KEEPER_KEY) deps.log("WARNING: this process was given the keeper key. The watchdog should hold only the pause key.");
deps.log(process.env.STOCK_ROUTE_B_PAUSER_KEY ? "pause key present" : "no pause key: alarm only");
const ac = new AbortController();
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { deps.log(`${sig}: stopping`); ac.abort(); });
await W.runWatchdog(deps, ac.signal, arg === "--once");
process.exit(0);
