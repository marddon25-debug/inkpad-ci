#!/usr/bin/env node
// STARKPad stock route B: ANNOUNCE ONE SALE'S RELEASE BY HAND (re-audit RA-A2 / round 3 R3-5).
//
// After a guardian `voidExpected()` (docs/STOCK_ROUTE_B_GO.md, "Emergency commands", RA-A1 order) every announcement
// made so far is void, honest ones included. The keeper announces again by itself every sale it still holds. This tool
// is for a sale whose order has LEFT the keeper's store (or never reached it): it reads the user's burn on Starknet,
// recomputes exactly what the keeper would announce (the same functions the keeper uses: snBurnOf, messageId,
// sellBoxOf, releaseKey, expectedMark, announcePlan), shows every field, and with --send makes the one call the
// keeper makes, RhStockRoute.expectRelease(order), from the keeper key through the keeper's own send path
// (stockRouteBRelay.ts liveDeps().rhExpect -> rhKeeperWrite: role keeper, kill switch off, one sender per key).
//
// Starknet holds the burn (S- token, router, box, amount, message), not the order's other fields. The order comes from
// the keeper's store (--order <hash>) or from a JSON copy (--order-file: the order page's / the user's saved copy, a
// wire SellOrder or a whole order record with `.sell`). The box is CREATE2 of the order's hash, so a copy that names
// the burn's box IS that order: no other order can match.
//
//   cd launchpad/web
//   node --experimental-strip-types scripts/stock-route-b-announce.mjs --tx <starknet burn tx> --order-file <order.json>
//   node --experimental-strip-types scripts/stock-route-b-announce.mjs --order <order hash>      (store copy; its burnTx)
//   ... [--after-void]   required when the burn or an earlier announcement of it is at or before the guard's expectFloor
//   ... [--send]         dry run without it (reads, checks, prints, journals; sends nothing)
//   ... [--json]         print the result as JSON
//
// It refuses (and sends nothing) when: the burn is not final on Starknet (ACCEPTED_ON_L2 / L1), the burn does not
// match the order (token, router, box, amount), the release is already delivered or already announced (not voided),
// the burn or a voided announcement is at or before expectFloor without --after-void, a rescue of the box is pending,
// or the keeper's own rule would not announce it now: a sale that can still sell is announced only by the keeper with
// its sale (sellOrRevert, R3-2); an ended sale only when its amount is over the router's public capacity, so it could
// never land without the reserve (round 2 H-1 / M-6). A release that fits the public part lands on public room.
//
// Exit codes: 0 dry run: would announce / --send: announced and isExpected reads true
//             1 mismatch: the order, the burn and the chain do not agree (or not a configured route)
//             2 usage   3 not final on Starknet yet (run again later)
//             4 nothing to do: already delivered or already announced
//             5 needs --after-void      6 the keeper's rule says not now (live sale, fits the public part, rescue pending)
//             7 send refused or failed (not the keeper role, kill switch, key not a keeper, reverted)
//             8 a chain read failed (nothing decided)
// Env (names only, read as the keeper reads them, never printed): STOCK_ROUTE_B_ROLE=keeper and STOCK_ROUTE_B_KEEPER_KEY
//   for --send; STOCK_ROUTE_B_RH_RPC, STARKNET_RPC_URL; the store (KV_REST_API_URL / KV_REST_API_TOKEN or LOCAL_KV=1)
//   for --order without --order-file and for the kill switch. Journal: STOCK_ROUTE_B_ANNOUNCE_JOURNAL (default
//   .data/stock-route-b-announce.jsonl), one JSON row per run, field values only.
import { readFileSync, mkdirSync, openSync, writeSync, fsyncSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const EXIT = { OK: 0, MISMATCH: 1, USAGE: 2, NOT_FINAL: 3, NOTHING: 4, NEEDS_AFTER_VOID: 5, NOT_NOW: 6, SEND: 7, UNREAD: 8 };

/** The keeper's own modules (the test registers the TS hooks first, then calls this). */
export async function loadModules() {
  const B = await import("../lib/starknet/stockRouteB.ts");
  const R = await import("../lib/server/starknet/stockRouteBRelay.ts");
  const { messageId } = await import("../lib/multichain/starknetRelay.ts");
  const { STARKNET_WARP } = await import("../lib/multichain/starknet.ts");
  return { B, R, messageId, snMailbox: STARKNET_WARP.mainnet.mailbox };
}

const same = (a, b) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
const iso = (s) => (s > 0n ? new Date(Number(s) * 1000).toISOString() : "-");
const FINAL = /^ACCEPTED_ON_L[12]$/;

/** The order from a JSON copy: a wire SellOrder, or an order record / API view with `.sell`. Throws on anything else. */
export function orderFromJson(B, j) {
  const w = j && typeof j === "object" && j.sell && typeof j.sell === "object" ? j.sell : j;
  for (const k of ["snUser", "token", "amount", "minOut", "keeperFee", "feeBps", "deadline", "lsId", "lsReceiver", "lsAmount", "lsExpiry", "lsAll", "salt"]) {
    if (w?.[k] === undefined || w[k] === null) throw new Error(`the order copy has no "${k}": not a sell order`);
  }
  return B.sellFromWire(w);
}

/** One pass: read, check, (send), journal. `io` = the chains, the clock, the keeper send, the journal; `M` = the
 *  keeper's modules (loadModules). Returns { code, reason, fields }. Pure apart from `io`. */
export async function announcePass(io, M, inp) {
  const { B, R, messageId, snMailbox } = M;
  const c = io.config;
  const f = { send: !!inp.send, afterVoid: !!inp.afterVoid, tx: inp.tx };
  const end = (code, reason) => { io.log({ kind: "stock-route-b-announce", code, reason, ...f }); return { code, reason, fields: f }; };
  const o = inp.order;
  // ── the order and the route it names
  let hash, box;
  try { hash = B.sellHash(o); box = B.sellBoxOf(c, o); } catch (e) { return end(EXIT.MISMATCH, `the order can't be used: ${e.message}`); }
  Object.assign(f, { orderHash: hash, user: o.snUser, token: o.token, amount: o.amount.toString(), lane: o.lane, box, deadline: iso(o.deadline), lsExpiry: iso(o.lsExpiry) });
  if (inp.orderHash && !same(inp.orderHash, hash)) return end(EXIT.MISMATCH, `the order copy hashes to ${hash}, not the order id given (${inp.orderHash})`);
  const isUsdg = same(o.token, B.USDG);
  const stock = isUsdg ? { ...c.usdg, ticker: "USDG" } : (() => { const e = Object.entries(c.stocks).find(([, s]) => same(s.token, o.token)); return e ? { ...e[1], ticker: e[0] } : null; })();
  if (!stock?.router || !stock?.sToken) return end(EXIT.MISMATCH, `the order's token ${o.token} is not a route in this config`);
  Object.assign(f, { ticker: stock.ticker, sToken: stock.sToken, router: stock.router });
  let onChainRouter;
  try { onChainRouter = await io.rh.routeOf(o.token); } catch (e) { return end(EXIT.UNREAD, `couldn't read routeOf on Robinhood (${e.message})`); }
  if (!same(onChainRouter, stock.router)) return end(EXIT.MISMATCH, `the route's router for ${stock.ticker} is ${onChainRouter}, the config says ${stock.router}`);
  // ── the burn on Starknet: final, and exactly this order's
  let rc;
  try { rc = await io.snReceipt(inp.tx); } catch (e) { return end(EXIT.UNREAD, `couldn't read the Starknet receipt (${e.message})`); }
  if (!rc) return end(EXIT.NOT_FINAL, "the Starknet transaction is not found yet");
  Object.assign(f, { snStatus: `${rc.execution_status ?? "-"}/${rc.finality_status ?? "-"}`, snBlock: rc.block_number ?? null });
  if (rc.execution_status === "REVERTED") return end(EXIT.MISMATCH, "the Starknet transaction reverted: it burned nothing");
  if (rc.execution_status !== "SUCCEEDED" || !FINAL.test(rc.finality_status ?? "") || rc.block_number === undefined) return end(EXIT.NOT_FINAL, `the Starknet transaction is not final yet (${f.snStatus}); run again once it is ACCEPTED_ON_L2`);
  const events = rc.events ?? [];
  const hit = B.snBurnOf(events, { mailbox: snMailbox, sToken: stock.sToken, router: stock.router, box, amount: o.amount });
  if (!hit) {
    const seen = B.snDispatches(events, { mailbox: snMailbox }).map(({ msg }) => { const w = B.warpBody(msg.body); return `from ${msg.sender} to ${msg.recipient} (domain ${msg.destination}): box ${w ? `0x${w.recipient.slice(-40)}` : "-"}, amount ${w ? w.amount : "-"}`; });
    f.burnSeen = seen;
    return end(EXIT.MISMATCH, `the transaction has no burn of ${o.amount} ${stock.ticker} from ${stock.sToken} to router ${stock.router} into box ${box}${seen.length ? `; it dispatched: ${seen.join("; ")}` : "; it dispatched no Hyperlane message"}`);
  }
  const id = messageId(hit.msg), key = B.releaseKey(stock.router, box, o.amount);
  Object.assign(f, { nonce: hit.msg.nonce, merkleIndex: hit.index, messageId: id, expectedHash: key });
  // ── the guard and the mailbox, read once
  let st;
  try {
    const [burnTime, delivered, at, floor, isExp, bucket, available, availableSale, paused, lastExpect, reserveOpen, rescuePending] = await Promise.all([
      io.snBlockTime(rc.block_number), io.rh.delivered(id), io.rh.expectedAt(key), io.rh.expectFloor(), io.rh.isExpected(stock.router, box, o.amount),
      io.rh.bucket(stock.router), io.rh.available(stock.router), io.rh.availableSale(stock.router), io.rh.paused(), io.rh.lastExpect(), io.rh.reserveOpen(), io.rh.rescuePending(box),
    ]);
    st = { burnTime: BigInt(burnTime), delivered, at: BigInt(at), floor: BigInt(floor), isExp, capacity: BigInt(bucket.capacity), available: BigInt(available), availableSale: BigInt(availableSale), paused, lastExpect: BigInt(lastExpect), reserveOpen, rescuePending };
  } catch (e) { return end(EXIT.UNREAD, `couldn't read the guard / mailbox (${e.message})`); }
  const mark = R.expectedMark(st.at, st.floor);
  Object.assign(f, {
    burnTime: iso(st.burnTime), delivered: st.delivered, expectedAt: st.at === 0n ? "0 (never announced)" : iso(st.at), expectFloor: st.floor === 0n ? "0 (nothing voided)" : iso(st.floor),
    isExpected: st.isExp, publicCapacity: st.capacity.toString(), available: st.available.toString(), availableSale: st.availableSale.toString(), paused: st.paused,
    lastExpect: iso(st.lastExpect), reserveOpen: st.reserveOpen, rescuePending: st.rescuePending,
  });
  // the guard's own isExpected and the keeper's key must agree: a different answer means the hash isn't the guard's
  if (st.isExp !== mark > 0n) return end(EXIT.MISMATCH, `the guard's isExpected (${st.isExp}) disagrees with expectedAt(${key}) past the floor: the expected hash is not the guard's`);
  if (st.delivered) return end(EXIT.NOTHING, "already delivered on Robinhood: nothing to announce");
  if (mark > 0n) return end(EXIT.NOTHING, "already announced and not voided (isExpected true): nothing to do");
  const voided = st.at !== 0n && st.at <= st.floor, beforeFloor = st.floor !== 0n && st.burnTime <= st.floor;
  if ((voided || beforeFloor) && !inp.afterVoid) return end(EXIT.NEEDS_AFTER_VOID, `${voided ? "its announcement was voided" : "the burn is older than the void floor"} (expectFloor ${f.expectFloor}): confirm the RA-A1 order is done (keeper off, relay operator off, keepers() and OperatorSet read) and pass --after-void`);
  if (st.rescuePending) return end(EXIT.NOT_NOW, "a rescue of this box is pending: the keeper never announces then (R3-2); wait for it to be executed or vetoed");
  // ── the keeper's rule (announcePlan; never a live sale in a separate send)
  const nowS = BigInt(Math.floor(io.now() / 1000));
  const until = o.deadline < o.lsExpiry ? o.deadline : o.lsExpiry;
  f.until = iso(until);
  const plan = R.announcePlan({ mark, nowS, until, amount: o.amount, publicCapacity: st.capacity, lateOnly: true });
  if (!plan.canAnnounce) {
    return end(EXIT.NOT_NOW, nowS <= until
      ? `the order can still sell until ${iso(until)}: a live sale is announced only by the keeper with its sale (sellOrRevert, R3-2). Put the order back in the keeper's store, or run this again after its end`
      : `its amount (${o.amount}) fits the public capacity (${st.capacity}): the release lands on public room as it refills; the keeper never announces such a release (M-6)`);
  }
  // ── the send
  const keeper = io.keeperAddress();
  f.keeper = keeper ?? "-";
  if (!inp.send) return end(EXIT.OK, `would announce: RhStockRoute(${c.route}).expectRelease(order) from the keeper key${keeper ? ` ${keeper}` : " (none in this process: --send needs STOCK_ROUTE_B_ROLE=keeper and the key)"}. Dry run: pass --send`);
  if (!keeper) return end(EXIT.SEND, "this process holds no keeper key (STOCK_ROUTE_B_ROLE=keeper and STOCK_ROUTE_B_KEEPER_KEY, as the keeper process reads them)");
  let isKeeper;
  try { isKeeper = await io.rh.keeper(keeper); } catch (e) { return end(EXIT.UNREAD, `couldn't read keeper(${keeper}) (${e.message})`); }
  if (!isKeeper) return end(EXIT.SEND, `${keeper} is not a keeper of the route (switched off?): the announcement would revert NotKeeper`);
  let r;
  try { r = await io.expect(c.route, o); } catch (e) { return end(EXIT.SEND, `not sent: ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}`); }
  f.rhTx = r.tx;
  if (!r.ok) return end(EXIT.SEND, `expectRelease reverted (${r.tx})`);
  let after;
  try { after = await io.rh.isExpected(stock.router, box, o.amount); } catch (e) { return end(EXIT.UNREAD, `sent (${r.tx}) but couldn't read isExpected after it (${e.message})`); }
  f.isExpectedAfter = after;
  if (!after) return end(EXIT.SEND, `sent (${r.tx}) but isExpected reads false (voided again in the same second?): run again`);
  return end(EXIT.OK, `announced: ${r.tx}`);
}

// ───────────────────────────── the live chains ─────────────────────────────

/** The io on the live chains with the keeper's own send (liveDeps().rhExpect). */
export async function liveIo(M, config, log) {
  const { rhClient, keeperAddress, liveDeps } = M.R;
  const { routeAbi, guardIsmAbi, mailboxAbi } = await import("../lib/starknet/stockRouteBAbi.ts");
  const { snRpc, StarknetRpcError } = await import("../lib/server/starknet/rpc.ts");
  const read = (address, abi, functionName, args = []) => rhClient().readContract({ address, abi, functionName, args });
  const g = (fn, args) => read(config.ism, guardIsmAbi, fn, args);
  const ism = await read(config.route, routeAbi, "ISM");
  if (!same(ism, config.ism)) throw new Error(`the route's ISM() is ${ism}, the config says ${config.ism}`);
  return {
    config, now: () => Date.now(), log, keeperAddress,
    snReceipt: async (tx) => snRpc("starknet_getTransactionReceipt", { transaction_hash: tx }).catch((e) => { if (e instanceof StarknetRpcError && e.code === 29) return null; throw e; }),
    snBlockTime: async (n) => (await snRpc("starknet_getBlockWithTxHashes", { block_id: { block_number: Number(n) } })).timestamp,
    rh: {
      routeOf: (t) => read(config.route, routeAbi, "routeOf", [t]),
      keeper: (a) => read(config.route, routeAbi, "keeper", [a]),
      rescuePending: (box) => read(config.route, routeAbi, "rescuePending", [box]),
      delivered: (id) => read(M.B.RH_MAILBOX, mailboxAbi, "delivered", [id]),
      expectedAt: (k) => g("expectedAt", [k]), expectFloor: () => g("expectFloor"), isExpected: (r, b, a) => g("isExpected", [r, b, a]),
      bucket: async (r) => { const b = await g("bucket", [r]); return { capacity: b[0] }; },
      available: (r) => g("available", [r]), availableSale: (r) => g("availableSale", [r]), paused: () => g("paused"), lastExpect: () => g("lastExpect"), reserveOpen: () => g("reserveOpen"),
    },
    expect: (route, order) => liveDeps().rhExpect(route, order),
  };
}

export function journal(file = (process.env.STOCK_ROUTE_B_ANNOUNCE_JOURNAL || "").trim() || path.join(process.cwd(), ".data", "stock-route-b-announce.jsonl")) {
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, "a");
  return (row) => { writeSync(fd, JSON.stringify({ t: new Date().toISOString(), ...row }, (_, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n"); fsyncSync(fd); };
}

export function parseArgs(argv) {
  const a = { send: false, afterVoid: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--send") a.send = true;
    else if (x === "--after-void") a.afterVoid = true;
    else if (x === "--json") a.json = true;
    else if (["--tx", "--order", "--order-file"].includes(x) && argv[i + 1] && !argv[i + 1].startsWith("--")) a[x.slice(2).replace("-file", "File")] = argv[++i];
    else return { error: `unknown or incomplete argument ${x}` };
  }
  if (a.tx && !/^0x[0-9a-fA-F]{1,64}$/.test(a.tx)) return { error: "--tx must be a Starknet transaction hash" };
  if (a.order && !/^0x[0-9a-fA-F]{64}$/.test(a.order)) return { error: "--order must be an order hash (0x + 64 hex)" };
  if (!a.order && !a.orderFile) return { error: "give --order <hash> and/or --order-file <path>" };
  if (!a.tx && !(a.order && !a.orderFile)) return { error: "give --tx <starknet burn tx> (only --order alone may take the store copy's burnTx)" };
  return a;
}

const USAGE = "usage: stock-route-b-announce.mjs (--tx <starknet burn tx> --order-file <order.json> [--order <hash>] | --order <hash> [--tx <tx>]) [--after-void] [--send] [--json]";

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) { console.error(`${a.error}\n${USAGE}`); return EXIT.USAGE; }
  const M = await loadModules();
  const parsed = M.B.parseRouteBConfig(JSON.parse(readFileSync(new URL("../lib/starknet/stockRouteB.json", import.meta.url), "utf8")));
  if (!("config" in parsed)) { console.error(`The route isn't deployed in this copy (missing: ${parsed.missing.join(", ")}).`); return EXIT.MISMATCH; }
  let order, tx = a.tx;
  try {
    if (a.orderFile) order = orderFromJson(M.B, JSON.parse(readFileSync(a.orderFile, "utf8")));
    else {
      const rec = await (await import("../lib/server/starknet/stockRouteB.ts")).loadRouteBOrder(a.order);
      if (!rec?.sell) { console.error(`No sell order ${a.order} in the store: give its copy with --order-file.`); return EXIT.MISMATCH; }
      order = orderFromJson(M.B, rec);
      tx ??= rec.burnTx;
      if (!tx) { console.error("The store copy has no verified burnTx yet: give --tx."); return EXIT.USAGE; }
    }
  } catch (e) { console.error(`Couldn't read the order: ${e.message}`); return EXIT.USAGE; }
  const log = journal();
  let io;
  try { io = await liveIo(M, parsed.config, log); } catch (e) { console.error(`Couldn't read the route: ${e.message}`); return EXIT.UNREAD; }
  const r = await announcePass(io, M, { order, orderHash: a.order, tx, send: a.send, afterVoid: a.afterVoid });
  if (a.json) console.log(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  else {
    for (const [k, v] of Object.entries(r.fields)) console.log(`${k.padEnd(16)} ${Array.isArray(v) ? v.join("\n                 ") : v}`);
    console.log(`\n${r.code === EXIT.OK ? "OK" : "REFUSED"} (exit ${r.code}): ${r.reason}`);
  }
  return r.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { register, registerHooks } = await import("node:module");
  registerHooks({ resolve(s, c, n) {
    if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (s === "next/server") return n("next/server.js", c);
    return n(s, c);
  } });
  register(new URL("./ts-esm-hook.mjs", import.meta.url));
  main().then((code) => process.exit(code), (e) => { console.error(e?.message ?? e); process.exit(EXIT.UNREAD); });
}
