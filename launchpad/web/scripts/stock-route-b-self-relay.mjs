#!/usr/bin/env node
// STARKPad stock route B: deliver your own message without STARKPad (stocks audit round 2, Starknet M4).
//
// The route's messages are delivered by STARKPad's relayer. If STARKPad is down, this tool finds your message, waits
// for the validators' signatures (their public buckets) and PRINTS the one transaction that delivers it. It holds no
// key and sends nothing: you send that transaction from any wallet of yours (anyone may deliver a signed message; you
// pay its gas). It talks only to public RPCs and the validators' buckets, never to a STARKPad server.
//
//   node --experimental-strip-types scripts/stock-route-b-self-relay.mjs rh-to-sn <robinhood tx hash>
//       a buy's stock, a refund, a returned sale, a sweep or flush: the Robinhood transaction that dispatched it
//   node --experimental-strip-types scripts/stock-route-b-self-relay.mjs sn-to-rh <starknet burn tx> <router> <box> <amount wei>
//       a sale: your Starknet burn, released into the order's sell box (router, box and amount are on your order page)
//
// Optional env: STOCK_ROUTE_B_RH_RPC (a Robinhood Chain RPC), STARKNET_RPC_URL (as the app reads it).
// What this does not cover: a sale over the route's public release room waits for STARKPad's announcement (only the
// keeper may announce); a rescue request's own message and executeRescue (docs/audit/STOCKS_AUDIT_ROUND2.md).
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });

/** Run one relay with sends captured; resolves with the calls to send (empty = nothing to send yet) and the view. */
export async function selfRelay(R, c, args, deps, opts = {}) {
  const out = [];
  const d = R.selfRelayDeps(deps, out);
  R.resetRelays();
  const view = args.kind === "rh-to-sn"
    ? R.relayRhToSn(c, args.tx, d)
    : R.relaySnToRh(c, args.tx, { router: args.router, box: args.box, amount: args.amount }, d);
  const until = Date.now() + (opts.waitMs ?? 15 * 60_000);
  while (!out.length && Date.now() < until) {
    if (view.delivered || (view.error && !view.held && !/retrying|Waiting for your/.test(view.error))) break;
    await (opts.tick ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(opts.tickMs ?? 1_000);
  }
  return { calls: out, view };
}

async function main() {
  const [kind, tx, router, box, amount] = process.argv.slice(2);
  if (!(kind === "rh-to-sn" && tx) && !(kind === "sn-to-rh" && tx && router && box && amount)) {
    console.error("usage: rh-to-sn <robinhood tx> | sn-to-rh <starknet tx> <router> <box> <amount wei>");
    process.exit(2);
  }
  const R = await import("../lib/server/starknet/stockRouteBRelay.ts");
  const B = await import("../lib/starknet/stockRouteB.ts");
  const parsed = B.parseRouteBConfig(JSON.parse(readFileSync(new URL("../lib/starknet/stockRouteB.json", import.meta.url), "utf8")));
  if (!("config" in parsed)) { console.error(`The route isn't deployed in this copy (missing: ${parsed.missing.join(", ")}).`); process.exit(1); }
  const args = kind === "rh-to-sn" ? { kind, tx } : { kind, tx, router, box, amount: BigInt(amount) };
  console.error("Reading your message and waiting for the validators' signatures (up to 15 minutes)...");
  const { calls, view } = await selfRelay(R, parsed.config, args, R.liveDeps());
  if (view.delivered && !calls.length) { console.log("Already delivered: nothing to send."); return; }
  if (!calls.length) { console.error(`Nothing to send yet: ${view.error ?? "-"}`); process.exit(1); }
  console.log("Send this from any wallet of yours (it delivers your message; you pay its gas):");
  console.log(JSON.stringify(calls, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

if (import.meta.url === `file://${process.argv[1]}`) main().then(() => process.exit(0), (e) => { console.error(e?.message ?? e); process.exit(1); });
