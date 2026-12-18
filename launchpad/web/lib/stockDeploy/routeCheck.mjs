// STARKPad stock route B: a line-for-line JavaScript port of StockRouteBDeploy.s.sol `check(address)` (_check,
// _checkVenues, _checkRoles, _checkRelays, _codeIs, _checkRoutes) for the owner's web deploy console. Solidity cannot be
// imported into a page, so this is a PORT: the labels are forge's, character for character, and
// web/scripts/stock-deploy-console.test.mjs pins them against the rehearsal's real `check` output (s7b-check.log).
// The forge command stays the reference; the page shows its own result and the CLI line to re-run it.
//
// `r` = injected reads (each async; any throw = the check could not be read = FAIL, as forge reverts):
//   route: mailbox usdg collateralCodeHash maxFeeBps maxKeeperFee feeBps feeRecipient keeper(a) rescueDelay rescueDelayEvm
//          exitGrace lsDepository maxLsDeposit surplusMin gasToStarknet laneOn(id) laneBuyImpl(id) venue(id) -> {router,
//          approveTarget, kind, enabled} owner guardian pendingOwner keepers() buyImpl sellImpl homeImpl routeOf(token)
//          routeCount isRouter(a)
//   guard: gFactory gMailbox gMaxPause gLoosenDelay gModuleType gPaused gPausedUntil gLastExpect gReserveOpen gExpectFloor
//          gPendingOwner gOwner gGuardian gPauser gCapacityOf(router) gWindow(router) gSaleShareBps(router)
//          gLoosenAt(router) gRegistered(router) [gPending(router) = [capacity, window, notBefore], optional]
//   other: hasCode(a) lsPaused() lsSolvers() implFactory(a) codeIs(a, which: route|guard|buyBox|sellBox|homeBox)
//          relayRoute(a) relayOwner(a) relayPendingOwner(a) relayOperator(relay, who)
//          coll(router) -> { owner, ism, snRouter, destinationGas, feeRecipient, wrappedToken, hook }
// `o` = { keepers: [addr], relayOperators: [addr], expect: "USDG,SPY", plan: object|null, rehearsal: false, feeBps: 50,
//        rescueDelayEvm, exitGrace, maxLsDeposit, saleShareBps: 8000, hook: 0x0, fastLane: 0, maxSharesPerHour }
// emit({ ok, what }) per line (ok null = a note). Returns true only when ALL GREEN.
import { V1, W3 } from "./snPlan.mjs";
import {
  MAILBOX, USDG, KYBER, LS_DEPOSITORY, COLLATERAL_CODE_HASH, MAX_FEE_BPS, MAX_KEEPER_FEE, FEE_BPS_DEFAULT, RESCUE_DELAY, RESCUE_DELAY_EVM_DEFAULT,
  EXIT_GRACE_DEFAULT, MAX_LS_DEPOSIT_DEFAULT, SURPLUS_MIN, GAS_TO_STARKNET, MAX_PAUSE, LOOSEN_DELAY, VENUE_KYBER, SALE_SHARE_BPS_DEFAULT, USDG_CAPACITY,
  STOCK_CAP_CEILING, WINDOW, SN_DOMAIN,
} from "./rhRoute.mjs";

const ZERO = "0x0000000000000000000000000000000000000000";
const eq = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const isZero = (a) => !a || BigInt(a) === 0n;

export async function routeCheck(route, r, o, emit) {
  const ok0 = (acc, cond, what) => { emit({ ok: !!cond, what }); return acc && !!cond; };
  const note = (what) => emit({ ok: null, what });
  // every failed read is counted in o.unread (when given): the caller shows a check that saw one as pending, not red
  const T = async (f, d = undefined) => { try { return await f(); } catch { if (o.unread) o.unread.n++; return d; } };
  const feeBps = BigInt(o.feeBps ?? FEE_BPS_DEFAULT);
  let ok = true;
  ok = ok0(ok, eq(await T(r.mailbox), MAILBOX), "route mailbox");
  ok = ok0(ok, eq(await T(r.usdg), USDG), "route USDG");
  ok = ok0(ok, eq(await T(r.collateralCodeHash), COLLATERAL_CODE_HASH), "collateral code hash");
  ok = ok0(ok, BigInt(await T(r.maxFeeBps, -1)) === BigInt(MAX_FEE_BPS) && BigInt(await T(r.maxKeeperFee, -1)) === MAX_KEEPER_FEE, "fee caps");
  const fb = await T(r.feeBps, -1), fr = await T(r.feeRecipient, ZERO);
  note(`platform fee now (bps) ${fb}`);
  note(`fee recipient (permanent) ${fr}`);
  ok = ok0(ok, BigInt(fb) === feeBps, "platform fee (ROUTEB_FEE_BPS, default 50)");
  ok = ok0(ok, !isZero(fr) && (await T(() => r.keeper(fr), true)) === false, "fee recipient (set, not a keeper)");
  ok = ok0(ok, BigInt(await T(r.rescueDelay, -1)) === RESCUE_DELAY, "rescue delay (Layerswap)");
  ok = ok0(ok, BigInt(await T(r.rescueDelayEvm, -1)) === BigInt(o.rescueDelayEvm ?? RESCUE_DELAY_EVM_DEFAULT), "rescue delay (pay to an EVM address)");
  ok = ok0(ok, BigInt(await T(r.exitGrace, -1)) === BigInt(o.exitGrace ?? EXIT_GRACE_DEFAULT), "exit grace (keeper-only window)");
  ok = ok0(ok, eq(await T(r.lsDepository), LS_DEPOSITORY) && (await T(() => r.hasCode(LS_DEPOSITORY), false)), "Layerswap Depository pinned");
  ok = ok0(ok, (await T(r.lsPaused, true)) === false, "Layerswap Depository not paused");
  const solvers = (await T(r.lsSolvers, [])) ?? [];
  ok = ok0(ok, solvers.length !== 0, "Layerswap Depository has whitelisted solvers");
  for (const s of solvers) note(`  solver ${s}`);
  const mld = await T(r.maxLsDeposit, -1);
  ok = ok0(ok, BigInt(mld) === BigInt(o.maxLsDeposit ?? MAX_LS_DEPOSIT_DEFAULT), "per-deposit cap = MAX_LS_DEPOSIT (default 1000e6)");
  note(`  maxLsDeposit ${mld}`);
  ok = ok0(ok, BigInt(await T(r.surplusMin, -1)) === SURPLUS_MIN && BigInt(await T(r.gasToStarknet, -1)) === GAS_TO_STARKNET, "surplus minimum and Starknet gas (permanent)");
  const fastLane = Number(o.fastLane ?? 0);
  let lanesOk = (await T(() => r.laneOn(0), false)) === true;
  // all 255 at once: issued together, viem folds them into one Multicall3 request (was 255 serial calls, and 429s)
  const lanes = await Promise.all(Array.from({ length: 255 }, (_, j) => T(() => r.laneBuyImpl(j + 1), "x")));
  lanes.forEach((bi, j) => { const id = j + 1; if (id !== fastLane && (bi === "x" || !isZero(bi))) { lanesOk = false; note(`  unexpected lane ${id}`); } });
  ok = ok0(ok, lanesOk, fastLane === 0 ? "lane 0 on, no other lane (fast lane not added)" : "lane 0 on, no lane but ROUTEB_FAST_LANE");
  // _checkVenues
  const k = await T(() => r.venue(1), null);
  let v = ok0(true, !!k && eq(k.router, KYBER) && eq(k.approveTarget, KYBER) && Number(k.kind) === VENUE_KYBER && k.enabled === true, "venue 1 = Kyber (checked calldata), enabled");
  let none = true;
  const venues = await Promise.all(Array.from({ length: 256 }, (_, id) => (id === 1 ? Promise.resolve(undefined) : T(() => r.venue(id), null))));
  venues.forEach((x, id) => {
    if (id === 1) return;
    if (!x || !isZero(x.router) || !isZero(x.approveTarget)) { none = false; note(`  unexpected venue id / router ${id} ${x?.router ?? "(unreadable)"}`); }
  });
  v = ok0(v, none, "no other venue (all 256 ids read)");
  ok = v && ok;
  ok = ok0(ok, eq(await T(r.gFactory), route) && eq(await T(r.gMailbox), MAILBOX), "guard wired to route + mailbox");
  ok = ok0(ok, BigInt(await T(r.gMaxPause, -1)) === MAX_PAUSE && BigInt(await T(r.gLoosenDelay, -1)) === LOOSEN_DELAY, "guard delays");
  ok = ok0(ok, Number(await T(r.gModuleType, -1)) === 1, "guard is ROUTING");
  ok = ok0(ok, (await T(r.gPaused, true)) === false, "guard not paused");
  note(`  guard pausedUntil ${await T(r.gPausedUntil, "?")}`);
  note(`  guard lastExpect ${await T(r.gLastExpect, "?")}`);
  ok = ok0(ok, (await T(r.gReserveOpen, true)) === false, "guard sale reserve closed (a keeper announced within 7 days)");
  note(`  guard expectFloor (announcements at or before it are void) ${await T(r.gExpectFloor, "?")}`);
  ok = (await checkRoles(r, o, ok0, note, T)) && ok;
  ok = (await checkRelays(route, r, o, ok0, note, T)) && ok;
  for (const [fn, label] of [["buyImpl", "buy impl factory"], ["sellImpl", "sell impl factory"], ["homeImpl", "home impl factory"]]) {
    const a = await T(r[fn], ZERO);
    ok = ok0(ok, eq(await T(() => r.implFactory(a)), route), label);
  }
  const guard = await T(r.ism, ZERO);
  ok = ok0(ok, await T(() => r.codeIs(route, "route"), false), "route code = built RhStockRoute");
  ok = ok0(ok, await T(() => r.codeIs(guard, "guard"), false), "guard code = built SStockGuardIsm");
  ok = ok0(ok, await T(async () => r.codeIs(await r.buyImpl(), "buyBox"), false), "buy impl code = built RhBuyBox");
  ok = ok0(ok, await T(async () => r.codeIs(await r.sellImpl(), "sellBox"), false), "sell impl code = built RhSellBox");
  ok = ok0(ok, await T(async () => r.codeIs(await r.homeImpl(), "homeBox"), false), "home impl code = built RhHomeBox");
  ok = (await checkRoutes(route, r, o, ok0, note, T)) && ok;
  if (!ok) note("NOT GREEN: fix every FAIL above before going live");
  else if (o.rehearsal) note("ALL GREEN (REHEARSAL: placeholder S- tokens, their enrolment was not compared with a plan)");
  else note("ALL GREEN");
  return ok;
}

async function checkRoles(r, o, ok0, note, T) {
  const ow = await T(r.owner, ZERO), g = await T(r.guardian, ZERO);
  let ok = ok0(true, !eq(g, ow) && (await T(() => r.keeper(g), true)) === false && (await T(() => r.keeper(ow), true)) === false, "guardian separate from owner; neither is a keeper");
  ok = ok0(ok, isZero(await T(r.pendingOwner, "0x1")), "route: no pending owner");
  ok = ok0(ok, isZero(await T(r.gPendingOwner, "0x1")), "guard: no pending owner");
  ok = ok0(ok, eq(await T(r.gOwner), ow), "guard owner = route owner");
  const gg = await T(r.gGuardian);
  ok = ok0(ok, eq(gg, g) && (await T(() => r.keeper(gg), true)) === false, "guard guardian = route guardian, not a keeper");
  const p = await T(r.gPauser, ZERO);
  ok = ok0(ok, !isZero(p) && !eq(p, ow) && !eq(p, g) && (await T(() => r.keeper(p), true)) === false, "guard pauser set; not owner, guardian or keeper");
  note(`  owner ${ow}`);
  note((await T(() => r.hasCode(ow), false)) ? "  owner is a contract (Safe / multisig)" : "  owner is an EOA (audit L-3: use a Safe before listing more than the launch set)");
  note(`  guard pauser ${p}`);
  const live = (await T(r.keepers, null)) ?? [];
  const ks = o.keepers ?? [];
  let same = ks.length !== 0 && live.length === ks.length;
  for (const a of live) { note(`  keeper on chain ${a}`); if (!ks.some((x) => eq(x, a))) same = false; }
  for (let j = 0; j < ks.length; ++j) {
    if ((await T(() => r.keeper(ks[j]), false)) !== true) same = false;
    for (let m = 0; m < j; ++m) if (eq(ks[m], ks[j])) same = false;
  }
  if (ks.length === 0) note("  KEEPERS was not given: the keeper list cannot be confirmed");
  return ok0(ok, same, "keeper list on chain = KEEPERS, exactly");
}

async function checkRelays(route, r, o, ok0, note, T) {
  let ok = true;
  const live = (await T(r.keepers, null)) ?? [];
  const ops = o.relayOperators ?? [];
  const ow = await T(r.owner, ZERO), g = await T(r.guardian, ZERO), p = await T(r.gPauser, ZERO);
  for (const k of live) {
    if (!(await T(() => r.hasCode(k), false))) continue;
    let ko = ZERO, good = false;
    const kr = await T(() => r.relayRoute(k), null);
    if (kr !== null) {
      ko = await T(() => r.relayOwner(k), ZERO);
      good = eq(kr, route) && isZero(await T(() => r.relayPendingOwner(k), "0x1")) && !isZero(ko) && !eq(ko, ow) && !eq(ko, g) && !eq(ko, p);
    }
    note(`  keeper is a contract ${k}`);
    note(`    relay owner ${ko}`);
    ok = ok0(ok, good, "      relay for this route; owner its own key; no pending owner");
    const isOp = (who) => T(() => r.relayOperator(k, who), true);
    const sep = good && !(await isOp(ow)) && !(await isOp(g)) && (isZero(p) || !(await isOp(p)));
    ok = ok0(ok, sep, "      relay: owner, guardian and pauser are not operators");
    for (const op of ops) {
      note(`    operator ${op}`);
      const own = !eq(op, ow) && !eq(op, g) && !eq(op, p);
      ok = ok0(ok, good && own && (await T(() => r.relayOperator(k, op), false)) === true, "      relay operator (RELAY_OPERATORS): set, and not owner, guardian or pauser");
    }
    ok = ok0(ok, ops.length !== 0, "      RELAY_OPERATORS given (its full list: OperatorSet logs, checked by routeb-go.mjs web-config)");
  }
  return ok;
}

async function checkRoutes(route, r, o, ok0, note, T) {
  let ok = true;
  const expectHook = o.hook ?? ZERO;
  const share = Number(o.saleShareBps ?? SALE_SHARE_BPS_DEFAULT);
  const plan = o.rehearsal ? null : o.plan;
  if (!o.rehearsal) {
    ok = ok0(ok, !!plan, `Starknet plan read: ${o.planPath ?? "(the plan this page built)"}`);
    if (plan) {
      ok = ok0(ok, eq(plan.route, route), "the plan was made for this route");
      const cc = typeof plan.collisionCheck === "string" ? plan.collisionCheck : "";
      ok = ok0(ok, cc.length !== 0 && !cc.includes("SKIPPED"), "the plan's collision check was read on Starknet (not --offline)");
    }
  }
  // o.wave3 (2026-12-15): the same per-route checks over the wave 3 tokens (plan.w3) instead of the 17 v1 ones
  const LIST = o.wave3 ? W3 : V1, OTHER = o.wave3 ? V1 : W3;
  const want = `,${o.expect ?? LIST.map((x) => x[0]).join(",")},`;
  let found = 0;
  for (let i = 0; i < LIST.length; ++i) {
    const [ticker, , , token] = LIST[i];
    const router = await T(() => r.routeOf(token), null);
    const wanted = want.includes(`,${ticker},`);
    if (router === null || isZero(router)) {
      if (router === null) ok = ok0(ok, false, `route ${ticker} (unreadable)`);
      else if (wanted) ok = ok0(ok, false, `route ${ticker} (expected, not deployed)`);
      else note(`(no route, none expected) ${ticker}`);
      continue;
    }
    ++found;
    // web console (2026-12-13): wave 2 routes are signed after this check and verified at their own step
    if (!wanted && o.extraOk?.includes(ticker)) { note(`route ${ticker}: wave 2, verified at its own step`); continue; }
    ok = ok0(ok, wanted, `route ${ticker} is in ROUTEB_EXPECT`);
    const c = (await T(() => r.coll(router), null)) ?? {};
    const guard = await T(r.ism, ZERO);
    const good = isZero(c.owner) && c.owner !== undefined && eq(c.ism, guard) && !isZero(c.snRouter) && BigInt(c.destinationGas ?? -1) === GAS_TO_STARKNET
      && isZero(c.feeRecipient) && c.feeRecipient !== undefined && eq(c.wrappedToken, token) && (await T(() => r.gRegistered(router), false)) === true && (await T(() => r.isRouter(router), false)) === true;
    ok = ok0(ok, good, `route ${ticker}`);
    if (plan) {
      const it = o.wave3 ? plan.w3?.[i] : plan.items[i + 2];
      const same = !!it && eq(it.token, token) && eq(it.router, router) && c.snRouter !== undefined && BigInt(c.snRouter) === BigInt(it.address);
      ok = ok0(ok, same, `    enrolled to the planned S- token ${ticker}`);
    }
    ok = ok0(ok, eq(c.hook, expectHook), `    hook (D2: mailbox default) ${ticker}`);
    const cap = BigInt(await T(() => r.gCapacityOf(router), 0));
    const window = BigInt(await T(() => r.gWindow(router), 0));
    const ceiling = eq(token, USDG) ? USDG_CAPACITY : BigInt(o.maxSharesPerHour ?? STOCK_CAP_CEILING);
    ok = ok0(ok, cap !== 0n && cap <= ceiling && window === WINDOW, `    rate limit (D6) ${ticker}`);
    ok = ok0(ok, Number(await T(() => r.gSaleShareBps(router), -1)) === share, `    sale reserve share ${ticker}`);
    // a queued loosen is green only when it is the owner's raise: same window, non-zero, within the ceiling, and equal to
    // o.raiseTargets[ticker] when one is given (2026-12-13: the $250,000/h raise of the Day 1 routes)
    const at = BigInt(await T(() => r.gLoosenAt(router), 1));
    const pend = at !== 0n && r.gPending ? await T(() => r.gPending(router), null) : null;
    const raiseTo = o.raiseTargets?.[ticker];
    const raiseOk = !!pend && BigInt(pend[0]) !== 0n && BigInt(pend[0]) <= ceiling && BigInt(pend[1]) === WINDOW && (raiseTo === undefined || BigInt(pend[0]) === BigInt(raiseTo));
    ok = ok0(ok, at === 0n || raiseOk, `    no queued loosen ${ticker}`);
    note(`  capacity/window ${ticker} ${cap} ${window}`);
  }
  // the other list's routes count too (each is verified at its own step); an unreadable one fails the count below
  let other = 0;
  for (const [ticker, , , token] of OTHER) {
    const router = await T(() => r.routeOf(token), null);
    if (router !== null && !isZero(router)) { ++found; ++other; note(`route ${ticker}: ${o.wave3 ? "one of the 17 v1 routes" : "wave 3"}, verified at its own step`); }
  }
  // forge's own label while no wave 3 route exists (the parity test compares labels with forge's `check`)
  return ok0(ok, BigInt(await T(r.routeCount, -1)) === BigInt(found), o.wave3 || other ? `no route outside the ${V1.length} v1 and ${W3.length} wave 3 tokens (route count read)` : "no route outside the 17 v1 tokens (route count read)");
}

/** keccak-free helper for codeIs: zero every [start, length) byte range of a hex code string. */
export function maskCode(code, ranges) {
  const b = String(code).replace(/^0x/, "").split("");
  for (const [start, len] of ranges) for (let k = start; k < start + len && k * 2 < b.length; k++) { b[2 * k] = "0"; b[2 * k + 1] = "0"; }
  return `0x${b.join("")}`;
}
export { SN_DOMAIN };
