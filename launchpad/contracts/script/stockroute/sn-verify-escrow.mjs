#!/usr/bin/env node
// STARKPad stocks fast lane (design S): READ-ONLY verification of a deployed StockEscrow and what surrounds it.
// No key, no transaction.
//
//   node script/stockroute/sn-verify-escrow.mjs --escrow-plan script/stockroute/out/sn-escrow-plan.json
//        --instant <instant.json>     every instant-mode setting the escrow must hold (format below)
//        --desk <RhSolverDesk on Robinhood> --desk-sweep-to <addr> [--desk-venue 1]
//        --lane <fast lane id on RhStockRoute> [--lane-on true]
//        [SN_RPC=https://starknet-rpc.publicnode.com RH_RPC=https://robinhood.drpc.org]
//
// instant.json (all integers as decimal strings or 0x hex; a ticker missing from "tokens" leaves its lines UNREAD):
//   { "inventorySolver": "0x..", "inventoryCold": "0x..", "bandKey": "0x0", "quoteKey": "0x0 or the stark key",
//     "swapMaxUsdc": "1000000000", "hourlyUsdc": "5000000000",
//     "tokens": { "SPY": { "perSwap": "...", "hourly": "...", "band": { "maxAge": 300, "maxWidthBps": 200 } },
//                 "NVDA": { "perSwap": "0", "hourly": "0" } } }
//   A band is pinned by its max age and its largest width (and, if given, "minPx" / "maxPx" exactly) and must be
//   fresh now; exact prices move every refresh. A token with perSwap 0 does not trade instantly and needs no band.
//
// Every line is one of
//     ok      the value was READ and equals what the plan says
//     FAIL    the value was READ and differs
//     UNREAD  the value could NOT be read (RPC error, missing contract, undecodable answer)
// "ALL GREEN" is printed only when every check is ok. One UNREAD is enough to withhold it: a check that did not run
// is never reported as passed. Exit code 0 only for ALL GREEN.
//
// Starknet: the escrow's class hash; that its external entry points are EXACTLY the 52 the source declares (31 of the
// order path + 21 of instant mode since the audit fix; so no upgrade, no listing, and no withdrawal function other
// than `withdraw_inventory`, which pays only the cold address, exists under any name); every field of config();
// every instant-mode setting against --instant (hot, cold, band key, quote key, caps, per-token caps and bands);
// USDC 6 and $STARKPAD 18 decimals; tokens_list();
// per token: enabled flag, class, owner 0, ISM, mailbox, router, decimals; the ISM (class, owner 0, validators,
// threshold); the hook is not the mailbox default; solvency (USDC held >= open orders + unclaimed fees; per token
// held >= open sells).
// Robinhood: routeOf(token) = the router the escrow pinned; the guard's sale reserve share per router (the fast
// lane's sells draw on it; there is no net-flow hook in route B as built, see STOCKS_DESIGN_S_BUILD_NOTES.md);
// the solver desk's runtime code (this build's RhSolverDesk, immutables masked) and immutables; the fast sell lane:
// its sell box must be EXACTLY the CREATE2 address of this build's RhSolverSellBox with the route's BoxConfig at
// that lane id, its buy box the standard one, its on/off state as expected. The Robinhood checks read the Foundry
// artifacts in contracts/out: they must be those of the build that deployed (a rebuild with other settings FAILs).
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
const require = createRequire(new URL("../../../web/package.json", import.meta.url));
const { hash } = require("starknet");
const { createPublicClient, http, parseAbi, getAddress, keccak256, encodeAbiParameters, concat, getContractAddress } = require("viem");
const CONTRACTS = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1] === undefined || arr[i + 1].startsWith("--") ? true : arr[i + 1]]] : a), []));
if (typeof args["escrow-plan"] !== "string") { console.error("usage: --escrow-plan <sn-escrow-plan.json> --instant <instant.json> --desk <addr> --desk-sweep-to <addr> [--desk-venue <id>] --lane <id> [--lane-on true|false]"); process.exit(1); }
const P = JSON.parse(readFileSync(args["escrow-plan"], "utf8"));
const SN_RPC = process.env.SN_RPC || "https://starknet-rpc.publicnode.com";
const RH_RPC = process.env.RH_RPC || "https://robinhood.drpc.org";
const RH_DOMAIN = 4663;
const RH_VALIDATORS = ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842"];
const ENTRY_POINTS = [
  "open_buy", "open_sell", "fill_buy", "fill_sell", "decline", "refund", "claim_fees", "sweep", "unpause", "revoke_pauser",
  "set_token_enabled", "set_max_order", "pause", "set_fees", "set_holder_min", "set_guardian", "set_pauser",
  "transfer_ownership", "accept_ownership", "renounce_ownership", "get_order", "order_id_of", "fee_for", "token_info",
  "message_used", "solvency", "token_solvency", "config", "tokens_list", "is_paused", "version",
  // instant mode (STOCKS_DESIGN_S_BUILD_NOTES.md section 8)
  "swap_buy", "swap_sell", "deposit_inventory", "withdraw_inventory", "set_inventory_solver", "set_quote_key",
  "set_swap_limits", "set_token_swap_limits", "instant_config", "token_swap_limits", "inventory_of", "quote_used",
  "quote_hash", "swap_room", "holdings",
  // audit fix (STOCKS_DESIGN_S_BUILD_NOTES.md "Audit fix changes (ABI)")
  "rotate_inventory_solver", "set_inventory_cold", "set_band_key", "set_price_band", "void_quotes", "price_band",
];

const n = (x) => BigInt(x);
const felt = (x) => "0x" + n(x).toString(16);
const snRpc = async (method, params) => {
  for (let k = 0; k < 4; k++) {
    const r = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500 * (k + 1))); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 160)}`);
    return j.result;
  }
  throw new Error("Starknet RPC throttled");
};
const call = (to, fn, cd = []) => snRpc("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map(felt) }, block_id: "latest" });
const classAt = (a) => snRpc("starknet_getClassHashAt", { block_id: "latest", contract_address: a });
const u256At = (r, i = 0) => { if (r.length < i + 2) throw new Error("short answer"); return n(r[i]) + (n(r[i + 1]) << 128n); };

const tally = { ok: 0, fail: 0, unread: 0 };
/** `read` returns the value; `want(value)` returns true/false. A throw in `read` is UNREAD, never ok and never FAIL. */
const check = async (what, read, want, show = (v) => String(v)) => {
  let v;
  try { v = await read(); } catch (e) { tally.unread++; console.log(`  UNREAD ${what}  (${String(e.message ?? e).slice(0, 120)})`); return undefined; }
  if (v === undefined || v === null) { tally.unread++; console.log(`  UNREAD ${what}  (no value)`); return undefined; }
  let good = false;
  try { good = want(v) === true; } catch { good = false; }
  if (good) { tally.ok++; console.log(`  ok     ${what}`); } else { tally.fail++; console.log(`  FAIL   ${what}  (read ${show(v)})`); }
  return v;
};
const eqFelt = (x) => (v) => n(v) === n(x);

console.log(`StockEscrow ${P.address}\nplan        ${args["escrow-plan"]}\nStarknet    ${new URL(SN_RPC).host}\nRobinhood   ${new URL(RH_RPC).host}\n`);
const E = P.address;
const C = P.config;

console.log("Starknet: the contract");
await check(`class hash = ${P.classHash}`, () => classAt(E), eqFelt(P.classHash), felt);
await check(`external entry points are exactly the ${ENTRY_POINTS.length} declared (no upgrade, listing or other withdrawal function)`, async () => {
  const cls = await snRpc("starknet_getClassAt", { block_id: "latest", contract_address: E });
  const ext = cls?.entry_points_by_type?.EXTERNAL;
  if (!Array.isArray(ext)) throw new Error("class has no entry point table");
  const l1 = cls.entry_points_by_type.L1_HANDLER ?? [];
  return { ext: ext.map((e) => n(e.selector)), l1: l1.length };
}, (v) => {
  const want = new Set(ENTRY_POINTS.map((f) => n(hash.getSelectorFromName(f))));
  return v.l1 === 0 && v.ext.length === want.size && v.ext.every((s) => want.has(s));
}, (v) => `${v.ext.length} external, ${v.l1} L1 handlers`);
await check("version = 1", () => call(E, "version"), (r) => n(r[0]) === 1n, (r) => r[0]);

console.log("\nStarknet: config()");
let cfg;
try { cfg = await call(E, "config"); if (cfg.length !== 21) throw new Error(`config() returned ${cfg.length} felts, expected 21`); } catch (e) { cfg = null; console.log(`  (config() unreadable: ${String(e.message).slice(0, 100)})`); }
const cf = (i) => () => { if (!cfg) throw new Error("config() was not read"); return cfg[i]; };
const fields = [
  ["usdc", C.usdc], ["fee token (STRK)", C.feeToken], ["mailbox", C.mailbox], ["Starknet domain", C.snDomain],
  ["synthetic class", C.syntheticClass], ["ISM", C.snRhIsm], ["ISM class", C.ismClass], ["zero-fee hook", C.zeroFeeHook],
  ["fee recipient", C.feeRecipient], ["sweep recipient", C.sweepRecipient], ["holder token ($STARKPAD)", C.holderToken],
  ["owner", C.owner], ["pending owner (none)", 0], ["guardian", C.guardian], ["pauser", C.pauser],
];
for (let i = 0; i < fields.length; i++) await check(`${fields[i][0]} = ${felt(fields[i][1])}`, cf(i), eqFelt(fields[i][1]), felt);
const paused = await check("paused flag read", cf(15), (v) => n(v) === 0n || n(v) === 1n);
if (paused !== undefined) console.log(`         new orders are ${n(paused) === 1n ? "PAUSED" : "open"}`);
await check(`standard fee = ${C.feeBps} bps (hard cap 100)`, cf(16), (v) => n(v) === n(C.feeBps) && n(v) <= 100n);
await check(`holder fee = ${C.holderFeeBps} bps`, cf(17), eqFelt(C.holderFeeBps));
await check(`holder minimum = ${C.holderMin}`, async () => u256At(cfg ?? [], 18), eqFelt(C.holderMin));
await check(`per-order cap = ${C.maxOrderUsdc} (USDC, 6 dp)`, cf(20), eqFelt(C.maxOrderUsdc));
await check("USDC has 6 decimals", () => call(C.usdc, "decimals"), (r) => Number(r[0]) === 6, (r) => r[0]);
await check("$STARKPAD (holder token) has 18 decimals (the holder minimum is in 1e18 units)", () => call(C.holderToken, "decimals"), (r) => Number(r[0]) === 18, (r) => r[0]);

console.log("\nStarknet: tokens (fixed at construction)");
await check(`tokens_list() = the plan's ${P.tokens.length} (token, router) pairs, in order`, () => call(E, "tokens_list"), (r) => {
  if (Number(r[0]) !== P.tokens.length || r.length !== 1 + 3 * P.tokens.length) return false;
  return P.tokens.every((t, k) => n(r[1 + 3 * k]) === n(t.token) && u256At(r, 2 + 3 * k) === n(t.router));
}, (r) => `${Number(r[0])} pairs`);
for (const t of P.tokens) {
  const s = `S-${t.ticker}`;
  const info = await check(`${s} listed with router ${t.router}`, () => call(E, "token_info", [t.token]), (r) => n(r[0]) === 1n && u256At(r, 2) === n(t.router));
  if (info !== undefined) console.log(`         ${s} is ${n(info[1]) === 1n ? "enabled" : "DISABLED for new orders"}`);
  await check(`${s} class = pinned synthetic class`, () => classAt(t.token), eqFelt(C.syntheticClass), felt);
  await check(`${s} owner = 0 (its upgrade and setters are dead)`, () => call(t.token, "owner"), (r) => n(r[0]) === 0n, (r) => r[0]);
  await check(`${s} ISM = pinned ISM`, () => call(t.token, "interchain_security_module"), (r) => n(r[0]) === n(C.snRhIsm), (r) => r[0]);
  await check(`${s} mailbox`, () => call(t.token, "mailbox"), (r) => n(r[0]) === n(C.mailbox), (r) => r[0]);
  await check(`${s} router for domain ${RH_DOMAIN}`, () => call(t.token, "routers", [RH_DOMAIN]), (r) => u256At(r) === n(t.router), (r) => felt(u256At(r)));
  await check(`${s} decimals = 18`, () => call(t.token, "decimals"), (r) => Number(r[0]) === 18, (r) => r[0]);
  await check(`${s} held >= open sells + instant inventory`, () => call(E, "holdings", [t.token]), (r) => r.length === 5 && u256At(r) >= n(r[2]) + n(r[3]) + n(r[4]), (r) => `held ${u256At(r)}, open ${n(r[2])}, inventory ${n(r[4])}`);
}

console.log("\nStarknet: ISM, hook, mailbox");
await check("ISM class = pinned class (it has no setter)", () => classAt(C.snRhIsm), eqFelt(C.ismClass), felt);
await check("ISM owner = 0", () => call(C.snRhIsm, "owner"), (r) => n(r[0]) === 0n, (r) => r[0]);
await check("ISM validators = Mitosis, Enigma, Abacus Works, Luganodes", () => call(C.snRhIsm, "get_validators"), (r) => Number(r[0]) === 4 && r.length === 5 && RH_VALIDATORS.every((v) => r.slice(1).some((x) => n(x) === n(v))), (r) => r.slice(1).join(","));
await check("ISM threshold = 3", () => call(C.snRhIsm, "get_threshold"), (r) => Number(r[0]) === 3, (r) => r[0]);
await check("mailbox local domain = 358974494", () => call(C.mailbox, "get_local_domain"), (r) => Number(r[0]) === 358974494, (r) => r[0]);
await check("zero-fee hook is not the mailbox default hook", () => call(C.mailbox, "get_default_hook"), (r) => n(r[0]) !== n(C.zeroFeeHook), (r) => r[0]);
await check("zero-fee hook charges 0 and can never charge", async () => [u256At(await call(C.zeroFeeHook, "get_protocol_fee")), u256At(await call(C.zeroFeeHook, "get_max_protocol_fee")), n((await call(C.zeroFeeHook, "owner"))[0])], (v) => v[0] === 0n && v[1] === 0n && v[2] === 0n, (v) => `fee ${v[0]}, max ${v[1]}, owner ${felt(v[2])}`);

console.log("\nStarknet: solvency");
const sol = await check("USDC held >= open buy orders + unclaimed fees + instant inventory", () => call(E, "holdings", [C.usdc]), (r) => r.length === 5 && u256At(r) >= n(r[2]) + n(r[3]) + n(r[4]), (r) => `held ${u256At(r)}, open ${n(r[2])}, fees ${n(r[3])}, inventory ${n(r[4])}`);
if (sol !== undefined) console.log(`         held ${u256At(sol)}  open ${n(sol[2])}  fees ${n(sol[3])}  inventory ${n(sol[4])}  stray ${u256At(sol) - n(sol[2]) - n(sol[3]) - n(sol[4])}`);

console.log(`\nStarknet: instant mode (every setting compared with ${typeof args.instant === "string" ? args.instant : "NOTHING: no --instant file, so every line below is UNREAD"})`);
let I = null;
if (typeof args.instant === "string") { try { I = JSON.parse(readFileSync(args.instant, "utf8")); } catch (e) { console.log(`  (could not read ${args.instant}: ${String(e.message).slice(0, 100)})`); } }
/** One pinned value: UNREAD when the expectation is missing, else `check` (UNREAD when the chain cannot be read). */
const pinned = async (what, expected, read, eq = (v, x) => n(v) === n(x), show = (v) => felt(v)) => {
  let x;
  try { x = expected(); } catch { x = undefined; }
  if (x === undefined || x === null) { tally.unread++; console.log(`  UNREAD ${what}  (no expected value: pass --instant with it)`); return undefined; }
  return check(`${what} = ${show(x)}`, read, (v) => eq(v, x), show);
};
let icfg = null;
try { icfg = await call(E, "instant_config"); if (icfg.length !== 8) throw new Error(`instant_config() returned ${icfg.length} felts, expected 8`); } catch (e) { icfg = null; console.log(`  (instant_config() unreadable: ${String(e.message).slice(0, 100)})`); }
const ic = (i) => () => { if (!icfg) throw new Error("instant_config() was not read"); return icfg[i]; };
await pinned("hot inventory solver", () => I?.inventorySolver, ic(0));
await pinned("cold address (the only destination of inventory)", () => I?.inventoryCold, ic(1));
await pinned("band key (0: only the cold address sets bands)", () => I?.bandKey, ic(2));
await pinned("quote key (0: instant mode off)", () => I?.quoteKey, ic(3));
await pinned("per-swap USDC cap (value at the band max)", () => I?.swapMaxUsdc, ic(5), undefined, (v) => String(n(v)));
await pinned("hourly USDC bucket (any 60 minutes: at most twice this)", () => I?.hourlyUsdc, ic(6), undefined, (v) => String(n(v)));
await check("max quote life = 60 s (compiled)", ic(7), (v) => n(v) === 60n, (v) => String(n(v)));
await check("roles of the seat: hot != cold, both set when a quote key is set; band key is not the hot account", async () => [n(ic(0)()), n(ic(1)()), n(ic(2)()), n(ic(3)())],
  ([hot, cold, bk, key]) => (key === 0n || (hot !== 0n && cold !== 0n)) && (hot === 0n || hot !== cold) && (bk === 0n || bk !== hot), (v) => v.map(felt).join(","));
if (icfg) console.log(`         quote epoch ${n(icfg[4])}  quote key ${n(icfg[3]) === 0n ? "0 (instant mode OFF)" : felt(icfg[3])}`);
let nowSn = null;
try { nowSn = BigInt((await snRpc("starknet_getBlockWithTxHashes", { block_id: "latest" })).timestamp); } catch (e) { console.log(`  (latest block time unreadable: ${String(e.message).slice(0, 80)})`); }
for (const t of P.tokens) {
  const s = `S-${t.ticker}`;
  const X = () => I?.tokens?.[t.ticker];
  const lim = await pinned(`${s} instant caps (per swap, hourly bucket) in shares raw`, () => (X() ? [X().perSwap, X().hourly] : undefined),
    () => call(E, "token_swap_limits", [t.token]), (r, x) => r.length === 2 && n(r[0]) === n(x[0]) && n(r[1]) === n(x[1]), (v) => v.map((y) => String(n(y))).join(" / "));
  const instantToken = X() && n(X().perSwap ?? 0) > 0n;
  if (!X()) { tally.unread++; console.log(`  UNREAD ${s} price band  (no expected value: pass --instant with it)`); continue; }
  if (!instantToken) {
    const b = await check(`${s} price band read (token not instant: no band required)`, () => call(E, "price_band", [t.token]), (r) => r.length === 4);
    if (b !== undefined) console.log(`         ${s} band ${n(b[0])}..${n(b[1])} max age ${n(b[2])} set at ${n(b[3])}`);
    continue;
  }
  const B = X().band ?? {};
  await check(`${s} price band: set, max age = ${B.maxAge}, at most ${B.maxWidthBps} bps wide${B.minPx !== undefined ? `, min ${B.minPx}` : ""}${B.maxPx !== undefined ? `, max ${B.maxPx}` : ""}, fresh now`,
    async () => { if (B.maxAge === undefined || B.maxWidthBps === undefined) throw new Error("--instant has no band.maxAge / band.maxWidthBps"); if (nowSn === null) throw new Error("block time was not read"); const r = await call(E, "price_band", [t.token]); if (r.length !== 4) throw new Error("short answer"); return r.map(n); },
    ([mn, mx, age, at]) => mn > 0n && mx >= mn && age === n(B.maxAge) && mx * 10_000n <= mn * (10_000n + n(B.maxWidthBps))
      && nowSn - at <= age && (B.minPx === undefined || mn === n(B.minPx)) && (B.maxPx === undefined || mx === n(B.maxPx)),
    (v) => `min ${v[0]} max ${v[1]} max age ${v[2]} set at ${v[3]} (now ${nowSn})`);
  if (lim === undefined) continue;
}

console.log("\nRobinhood");
const rh = createPublicClient({ transport: http(RH_RPC) });
const ROUTE = getAddress(P.route);
const ROUTE_ABI = parseAbi([
  "function routeOf(address) view returns (address)", "function ISM() view returns (address)", "function USDG() view returns (address)",
  "function laneOn(uint8) view returns (bool)", "function sellImplOf(uint8) view returns (address)",
  "function buyImplOf(uint8) view returns (address)", "function BUY_IMPL() view returns (address)",
  "function FEE_RECIPIENT() view returns (address)", "function MAX_FEE_BPS() view returns (uint16)",
  "function MAX_KEEPER_FEE() view returns (uint256)", "function LS_DEPOSITORY() view returns (address)",
  "function SURPLUS_MIN() view returns (uint256)",
]);
/** Foundry artifact of this build (contracts/out); a missing file makes the check that needs it UNREAD. */
const artifact = (name) => { const f = `${CONTRACTS}/out/${name}.sol/${name}.json`; if (!existsSync(f)) throw new Error(`no artifact ${f} (run forge build of the deploying build)`); return JSON.parse(readFileSync(f, "utf8")); };
/** Runtime code with every immutable slot zeroed (positions from the artifact), as a lowercase hex string. */
const maskImmutables = (hex, refs) => { const b = Buffer.from(String(hex).replace(/^0x/, ""), "hex"); for (const list of Object.values(refs ?? {})) for (const { start, length } of list) b.fill(0, start, start + length); return b.toString("hex"); };
const GUARD_ABI = parseAbi(["function saleShareBps(address) view returns (uint16)", "function available(address) view returns (uint256)", "function availableSale(address) view returns (uint256)"]);
const rd = (address, abi, functionName, a = []) => rh.readContract({ address, abi, functionName, args: a });
await check("chain id = 4663", () => rh.getChainId(), (v) => v === RH_DOMAIN);
const guard = await check("route's guard ISM read", () => rd(ROUTE, ROUTE_ABI, "ISM"), (v) => n(v) !== 0n);
for (const t of P.tokens) {
  await check(`routeOf(${t.ticker}) = ${t.router}`, () => rd(ROUTE, ROUTE_ABI, "routeOf", [t.rhToken]), (v) => getAddress(v) === getAddress(t.router));
  const share = await check(`${t.ticker} sale reserve share > 0 (fast sells settle through it)`, () => { if (!guard) throw new Error("guard address was not read"); return rd(getAddress(guard), GUARD_ABI, "saleShareBps", [t.router]); }, (v) => Number(v) > 0 && Number(v) <= 10_000);
  if (share !== undefined && guard) {
    try {
      const [pub, sale] = await Promise.all([rd(getAddress(guard), GUARD_ABI, "available", [t.router]), rd(getAddress(guard), GUARD_ABI, "availableSale", [t.router])]);
      console.log(`         ${t.ticker} share ${Number(share) / 100}%  room now: public ${pub}  sale reserve ${sale}`);
    } catch (e) { console.log(`         ${t.ticker} room now: not read (${String(e.message).slice(0, 60)})`); }
  }
}
if (typeof args.desk === "string") {
  const DESK = getAddress(args.desk);
  const DESK_ABI = parseAbi(["function ROUTE() view returns (address)", "function USDG() view returns (address)", "function MAILBOX() view returns (address)", "function SWEEP_TO() view returns (address)", "function VENUE_ID() view returns (uint8)"]);
  await check("desk has code", () => rh.getCode({ address: DESK }), (v) => typeof v === "string" && v.length > 2, (v) => `${(String(v).length - 2) / 2} bytes`);
  await check("desk runtime code = this build's RhSolverDesk (immutable slots masked; each immutable is checked below)", async () => {
    const art = artifact("RhSolverDesk");
    const code = await rh.getCode({ address: DESK });
    if (typeof code !== "string" || code.length <= 2) throw new Error("no code");
    return { got: maskImmutables(code, art.deployedBytecode.immutableReferences), want: maskImmutables(art.deployedBytecode.object, art.deployedBytecode.immutableReferences) };
  }, (v) => v.got.length === v.want.length && v.got === v.want, (v) => `${v.got.length / 2} vs ${v.want.length / 2} bytes, differ`);
  await check(`desk ROUTE = ${ROUTE}`, () => rd(DESK, DESK_ABI, "ROUTE"), (v) => getAddress(v) === ROUTE);
  await check("desk USDG = the route's USDG", async () => [await rd(DESK, DESK_ABI, "USDG"), await rd(ROUTE, ROUTE_ABI, "USDG")], (v) => getAddress(v[0]) === getAddress(v[1]), (v) => v.join(" vs "));
  await check("desk MAILBOX = Robinhood mailbox 0x3a867f...2aa7", () => rd(DESK, DESK_ABI, "MAILBOX"), (v) => getAddress(v) === getAddress("0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7"));
  if (typeof args["desk-sweep-to"] === "string") await check(`desk SWEEP_TO = ${args["desk-sweep-to"]}`, () => rd(DESK, DESK_ABI, "SWEEP_TO"), (v) => getAddress(v) === getAddress(args["desk-sweep-to"]));
  else { tally.unread++; console.log("  UNREAD desk SWEEP_TO  (pass --desk-sweep-to <addr> to compare it)"); }
  await check(`desk VENUE_ID = ${args["desk-venue"] ?? 1}`, () => rd(DESK, DESK_ABI, "VENUE_ID"), (v) => Number(v) === Number(args["desk-venue"] ?? 1));
} else console.log("  (desk not checked: pass --desk <addr>. Not counted as a pass.)");
if (typeof args.lane === "string") {
  const L = Number(args.lane);
  const wantOn = String(args["lane-on"] ?? "true") !== "false";
  if (!Number.isInteger(L) || L < 1 || L > 255) { tally.fail++; console.log(`  FAIL   --lane ${args.lane} is not a lane id 1..255`); }
  else {
    // RhStockRoute.addLane: sellImpl = CREATE2(route, keccak256(abi.encode(lane, KIND_SELL = 2)),
    //   RhSolverSellBox.creationCode ++ abi.encode(BoxConfig(USDG, FEE_RECIPIENT, MAX_FEE_BPS, MAX_KEEPER_FEE, LS_DEPOSITORY, SURPLUS_MIN)))
    let expected = null;
    try {
      const art = artifact("RhSolverSellBox");
      if (Object.keys(art.bytecode.linkReferences ?? {}).length) throw new Error("artifact has link references");
      const [usdg, feeTo, maxFee, maxKeeper, lsDep, surplus] = await Promise.all(["USDG", "FEE_RECIPIENT", "MAX_FEE_BPS", "MAX_KEEPER_FEE", "LS_DEPOSITORY", "SURPLUS_MIN"].map((f) => rd(ROUTE, ROUTE_ABI, f)));
      const cfg = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint16" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }], [usdg, feeTo, maxFee, maxKeeper, lsDep, surplus]);
      const salt = keccak256(encodeAbiParameters([{ type: "uint8" }, { type: "uint8" }], [L, 2]));
      expected = getContractAddress({ opcode: "CREATE2", from: ROUTE, salt, bytecode: concat([art.bytecode.object, cfg]) });
    } catch (e) { tally.unread++; console.log(`  UNREAD fast lane ${L} expected sell box address  (${String(e.message).slice(0, 120)})`); }
    if (expected) await check(`fast lane ${L} sell box = ${expected} (CREATE2 of this build's RhSolverSellBox with the route's BoxConfig at lane ${L})`, () => rd(ROUTE, ROUTE_ABI, "sellImplOf", [L]), (v) => getAddress(v) === expected);
    await check(`fast lane ${L} buy box = the standard buy box (BUY_IMPL)`, async () => [await rd(ROUTE, ROUTE_ABI, "buyImplOf", [L]), await rd(ROUTE, ROUTE_ABI, "BUY_IMPL")], (v) => n(v[0]) !== 0n && getAddress(v[0]) === getAddress(v[1]), (v) => v.join(" vs "));
    if (expected) await check(`fast lane ${L} sell box has code and its FACTORY is the route`, async () => [await rh.getCode({ address: expected }), await rd(expected, parseAbi(["function FACTORY() view returns (address)"]), "FACTORY")], (v) => typeof v[0] === "string" && v[0].length > 2 && getAddress(v[1]) === ROUTE, (v) => `factory ${v[1]}`);
    await check(`fast lane ${L} is ${wantOn ? "ON" : "OFF"} (keeper fills)`, () => rd(ROUTE, ROUTE_ABI, "laneOn", [L]), (v) => v === wantOn);
  }
} else console.log("  (fast sell lane not checked: pass --lane <id>. Not counted as a pass.)");

const skipped = (typeof args.desk === "string" ? 0 : 1) + (typeof args.lane === "string" ? 0 : 1) + (I ? 0 : 1);
console.log(`\n${tally.ok} ok, ${tally.fail} FAIL, ${tally.unread} UNREAD${skipped ? `, ${skipped} section(s) not requested` : ""}`);
if (tally.fail === 0 && tally.unread === 0 && tally.ok > 0 && skipped === 0) { console.log("ALL GREEN"); process.exit(0); }
if (tally.fail === 0 && tally.unread === 0 && tally.ok > 0) { console.log("GREEN FOR WHAT WAS CHECKED ONLY: the sections above marked 'not checked' were not read. Not a full pass."); process.exit(2); }
console.log(tally.fail ? "NOT GREEN: at least one value differs from the plan." : "NOT GREEN: at least one value could not be read; nothing is known about it.");
process.exit(1);
