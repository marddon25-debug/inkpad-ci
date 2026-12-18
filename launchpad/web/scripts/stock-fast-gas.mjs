#!/usr/bin/env node
// STARKPad stocks fast lane: GAS TOP-UP MONITOR for the hot solver (Starknet STRK + Robinhood ETH), the band key, the
// guardian and pauser (Starknet) and the keeper (Robinhood). One pass per run (cron it every 5 minutes): reads every
// balance, keeps an hour of readings for the burn rate, pages under the page level or under 4 h of runway (once an hour
// per account), and with --send refills below the refill level up to the target from a FUNDER account (at most 4 a day
// per account). While the kill switch is on only the incident accounts (guardian, pauser) are refilled.
//
//   node scripts/stock-fast-gas.mjs [--send] [--json]
// accounts (unset = not monitored): STOCK_FAST_SN_ACCOUNT (hot-sn), STOCK_FAST_BAND_ACCOUNT, STOCK_FAST_GUARD_ACCOUNT,
//   STOCK_FAST_PAUSER_SN, STOCK_FAST_RH_SOLVER (hot-rh), STOCK_FAST_KEEPER_RH.
// funders (unset = that chain is topped up by hand; the alert says so): STOCK_FAST_GAS_FUNDER_SN + STOCK_FAST_GAS_FUNDER_SN_KEY,
//   STOCK_FAST_GAS_FUNDER_RH_KEY. --send needs STOCK_FAST_ROLE=gas. Alerts: journal + STOCK_FAST_ALERT_WEBHOOK.
import { O, parseArgs, env, kill, journal, alarmer, snBalance, rhEthBalance, snSender, rhSender, fileState, show } from "./stock-fast-ops-cli.mjs";
const a = parseArgs();
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const L = O.GAS_LEVELS;
const accounts = [
  ["hot-sn", "starknet", "STOCK_FAST_SN_ACCOUNT", L.hotSn, false],
  ["band-sn", "starknet", "STOCK_FAST_BAND_ACCOUNT", L.bandSn, false],
  ["guardian-sn", "starknet", "STOCK_FAST_GUARD_ACCOUNT", L.incidentSn, true],
  ["pauser-sn", "starknet", "STOCK_FAST_PAUSER_SN", L.incidentSn, true],
  ["hot-rh", "robinhood", "STOCK_FAST_RH_SOLVER", L.hotRh, false],
  ["keeper-rh", "robinhood", "STOCK_FAST_KEEPER_RH", L.keeperRh, false],
].filter(([, , v]) => env(v)).map(([name, chain, v, lv, duringKill]) => ({ name, chain, address: env(v), ...lv, duringKill }));
if (!accounts.length) { console.error("no account is configured (see the header)"); process.exit(2); }
const log = journal(undefined, "gas");
const refill = {};
if (env("STOCK_FAST_GAS_FUNDER_SN")) refill.starknet = async (to, amt) => (await snSender("STOCK_FAST_GAS_FUNDER_SN", "STOCK_FAST_GAS_FUNDER_SN_KEY"))([{ contract_address: STRK, entry_point: "transfer", calldata: [to, "0x" + (amt & ((1n << 128n) - 1n)).toString(16), "0x" + (amt >> 128n).toString(16)] }]);
if (env("STOCK_FAST_GAS_FUNDER_RH_KEY")) refill.robinhood = async (to, amt) => (await rhSender("STOCK_FAST_GAS_FUNDER_RH_KEY")).sendEth(to, amt);
const r = await O.gasPass({
  now: Date.now, log, alarm: alarmer(log), kill, ...fileState("gas", O.emptyGasState), refill,
  balance: (x) => (x.chain === "starknet" ? snBalance(STRK, x.address) : rhEthBalance(x.address)),
}, { send: !!a.send, accounts });
if (a.json) console.log(show(r));
else {
  for (const x of r.rows) console.log(`${x.level.padEnd(7)} ${x.name.padEnd(12)} ${x.chain.padEnd(9)} ${x.balance === null ? "unread" : (Number(BigInt(x.balance) / 10n ** 12n) / 1e6).toFixed(4)} ${x.chain === "starknet" ? "STRK" : "ETH"}  runway ${x.runwayH ?? "-"} h${x.refill ? `  refill ${(Number(BigInt(x.refill) / 10n ** 12n) / 1e6).toFixed(4)}` : ""}${r.refused[x.name] ? `  (not sent: ${r.refused[x.name]})` : ""}`);
  if (r.sent.length) console.log(`sent: ${r.sent.map((s) => `${s.name} ${s.ref}`).join(", ")}`);
}
process.exit(r.rows.some((x) => x.level === "page" || x.level === "unread") ? 1 : 0);
