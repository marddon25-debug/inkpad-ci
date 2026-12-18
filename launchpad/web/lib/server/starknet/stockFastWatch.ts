import "server-only";
// STARKPad stocks fast lane (design S v2 §8): the watchdog's fast-lane checks, as ONE module the existing route B
// watchdog calls (it is not edited here). The hook, one line inside its cycle:
//
//     await fastWatchHook().catch(() => {});        // import { fastWatchHook } from "./stockFastWatch";
//
// RULE 8.0, kept by construction and pinned by scripts/stock-fast-watch.test.mjs: NO STRANGER-CONTROLLABLE INPUT MAY
// PAUSE OR KILL. Concretely:
//   - a balance that is HIGHER than expected never does anything (anyone can send tokens anywhere);
//   - only events of the pinned escrow that carry the pinned solver in their keys are looked at;
//   - orders this lane did not quote are never counted, never refunded by us, never a reason for anything;
//   - an UNREAD input never pauses or kills: after UNKNOWN_CYCLES_OFF cycles it turns fast quotes off, nothing more;
//   - "off" (no new fast quotes, reversible, the standard route keeps working) is the only automatic action for
//     anything a user's own behaviour can influence; "kill" needs a fact only the solver or the contracts can create.
// The module writes the row the quote API requires (snf:watch, older than 60 s = no fast quotes) and returns alarms
// and actions; it sends no transaction itself. `pauseEscrow` / `quoteKeyOff` / `refund` run only through the io the
// caller passes (live: only with STOCK_FAST_ROLE=guardian and the guard key; see stockFastLive.ts guardSender). A
// guardian action (pause, quote key to 0) is taken only together with the kill switch, which is set FIRST. Both are
// safe for users by construction: the pause stops new orders and new swaps only (instant mode holds nothing for a user;
// open orders still fill or refund), and a zero quote key only makes outstanding quotes revert cleanly.
// Instant mode adds: W4 counts the inventory as owed; W10i a swap whose quote id this server never issued is a stolen
// quote key (only that key's holder can create one): kill, quote key to 0, pause; a swap priced far from the reference
// pages. W6 orders in transit too long; W9 allowances (page); W11 the canary quote per ticker (fails = quotes off).
import { FAST } from "../../starknet/stockFast";
import { K, setKill, type FastBeat, type FastStore, type FastWatchRow } from "./stockFastStore";
import { BAND_ALARM_MS, DROP_KILL_6, GAS, floatPlan, gasPlan, unexplainedDrop, type FloatSample, type LedgerEntry } from "./stockFastFloat";
import type { FastJob } from "./stockFastSolver";

export interface FastAlarm { key: string; level: "page" | "warn" | "info"; text: string }
export const UNKNOWN_CYCLES_OFF = 8, BACKING_CONFIRM_MS = 12_000, SOLVER_SILENT_MS = 60_000, LOCK_UNDELIVERED_MS = 120_000, STUCK_AFTER_S = 30;
export const MISMATCH_KILL = 3, AT_MIN_WINDOW = 10, AT_MIN_KILL = 8, AT_MIN_BPS = 5, REST_DUST_6 = 5_000_000n;

export interface TickerFacts {
  ticker: string;
  /** W1, read at MATCHED blocks: S- supply on Starknet, stock locked in the collateral router; null = unknown. */
  supply: bigint | null; backing: bigint | null; inTransit: bigint | null;
  /** W4: the escrow's own S- balance against its open sell orders and (instant mode) the token inventory. */
  escrowTokens: bigint | null; openTokens: bigint | null; inventory?: bigint | null;
  /** W2: stock sitting on the desk or the solver's Robinhood address, in dollars (6 dp). */
  atRest6: bigint | null;
  /** W18: the guard's room for this ticker's releases. */
  room: { available: bigint; availableSale: bigint; paused: boolean } | null;
  /** tokens of one maximum sale at the current price; null = unknown */
  maxSaleTokens: bigint | null;
}
/** A fill event of the pinned escrow whose keys carry the pinned solver (the live reader filters on both). */
export interface FillFact { id: string; side: "buy" | "sell"; delivered: bigint; minOut: bigint; tx: string; onChain: boolean }
/** W10i: a SwapBuy / SwapSell of a pinned escrow. `issued`: this server's store holds a signed quote with that id
 *  (false = the quote key signed something the quote API never issued). `offBps`: the swap's price against the
 *  reference at the time it was read, signed so that positive = against the solver; null = no reference. */
export interface SwapFact { quoteId: string; ticker: string; side: "buy" | "sell"; usd6: bigint; tokens: bigint; tx: string; issued: boolean; offBps: number | null }
/** W11: one canary quote per ticker, checked with the browser's rules. "skipped" = refused for a legitimate reason
 *  (market closed, no inventory, limits): not a pass, not a failure. */
export interface CanaryFact { ticker: string; status: "ok" | "fail" | "skipped"; why: string }
export interface FastWatchIo {
  now(): number;
  store: FastStore;
  tickers(): Promise<TickerFacts[]>;
  /** W4: escrow USDC balance, open_usdc, fees_accrued and (instant mode) the USDC inventory. */
  escrowUsdc(): Promise<{ balance: bigint; open: bigint; fees: bigint; inventory?: bigint } | null>;
  fills(): Promise<FillFact[] | null>;
  lanes(): Promise<{ rhsn: boolean; snrh: boolean } | null>;
  /** W12 / W13: a digest of the escrow's config and the desk's pinned values; null = unknown. */
  configDigest(): Promise<string | null>;
  /** W9: allowances of the solver's accounts above what one order needs (a list of plain descriptions). */
  allowances(): Promise<string[] | null>;
  jobs(): Promise<FastJob[] | null>;
  ledger(): Promise<LedgerEntry[] | null>;
  /** W10i: instant swaps since the last cycle (optional: absent = instant mode is not watched, reported unread when on). */
  swaps?(): Promise<SwapFact[] | null>;
  /** W11: the canary quotes (optional). */
  canary?(): Promise<CanaryFact[] | null>;
  /** Optional senders. Absent = the action is returned and alarmed, not executed. */
  pauseEscrow?(): Promise<string>;
  quoteKeyOff?(): Promise<string>;
  /** void_quotes(): bump the epoch, so every quote already signed reverts ("cancel all quotes"); hot or cold only. */
  voidQuotes?(): Promise<string>;
  refund?(escrow: string, id: string): Promise<string>;
}
export interface FastWatchState {
  unknown: number; shortSince: Record<string, number>; mismatches: number[]; baseline: string | null; outsideSince: number | null;
  samples: FloatSample[]; alarmed: Record<string, number>; lastSweepAt: number;
}
export const emptyFastWatchState = (): FastWatchState => ({ unknown: 0, shortSince: {}, mismatches: [], baseline: null, outsideSince: null, samples: [], alarmed: {}, lastSweepAt: 0 });
export interface FastWatchResult { state: FastWatchState; row: FastWatchRow; alarms: FastAlarm[]; kill: string | null; actions: { type: "pause_escrow" | "quote_key_off" | "void_quotes" | "refund"; id?: string; escrow?: string; done: boolean; ref?: string }[]; unread: string[] }
export const TRANSIT_BUY_MS = 60_000, TRANSIT_SELL_MS = 30_000, SWAP_OFF_PAGE_BPS = 200;

// ───────────────────────────── pure checks ─────────────────────────────

/** W1: is the S- supply above what backs it? Only a shortfall counts; unknown is unknown. */
export function backingShort(t: Pick<TickerFacts, "supply" | "backing" | "inTransit">): bigint | null {
  if (t.supply === null || t.backing === null || t.inTransit === null) return null;
  const short = t.supply - t.backing - t.inTransit;
  return short > 0n ? short : 0n;
}
/** W4: the escrow holds less than it owes. A surplus is nothing. */
export const escrowShort = (bal: bigint, owed: bigint) => (bal < owed ? owed - bal : 0n);
/** W3: fills on chain that the journal can't explain (no job, or a job that never sent a fill). */
export function fillMismatches(fills: readonly FillFact[], jobs: readonly FastJob[]): FillFact[] {
  const by = new Map(jobs.map((j) => [BigInt(j.id), j]));
  return fills.filter((f) => { const j = by.get(BigInt(f.id)); return !j || j.side !== f.side || !(j.fillTx || j.intent?.action === "fill_buy" || j.intent?.action === "fill_sell" || j.userOutcome === "filled"); });
}
/** W10: of the last AT_MIN_WINDOW buy fills, how many delivered within AT_MIN_BPS of the signed minimum. */
export function atMinimumCount(fills: readonly FillFact[]): { n: number; of: number } {
  const last = fills.filter((f) => f.side === "buy" && f.minOut > 0n).slice(-AT_MIN_WINDOW);
  return { n: last.filter((f) => (f.delivered - f.minOut) * 10_000n <= f.minOut * BigInt(AT_MIN_BPS)).length, of: last.length };
}
/** W5: quoted orders still unresolved after their deadline. */
export const stuckJobs = (jobs: readonly FastJob[], nowS: number) => jobs.filter((j) => j.userOutcome === "pending" && j.state !== "IGNORED" && nowS > j.deadline + STUCK_AFTER_S);
/** W17: a purchase whose lock has not been delivered or unwound in time. */
export const undeliveredLocks = (jobs: readonly FastJob[], now: number) => jobs.filter((j) => ["LOCKED", "SIGNED", "STRANDED"].includes(j.state) && now - j.updatedAt > LOCK_UNDELIVERED_MS);
/** W16: a fill the journal calls landed that the chain no longer has. */
export const reorged = (fills: readonly FillFact[]) => fills.filter((f) => !f.onChain);
const BUY_TRANSIT = new Set(["ACCEPTED", "RH_SENT", "LOCKED", "SIGNED", "FILL_SENT"]);
/** W6: quoted orders in transit too long: a buy not delivered 60 s after it was seen, a sell not paid after 30 s. */
export function inTransitTooLong(jobs: readonly FastJob[], now: number): FastJob[] {
  return jobs.filter((j) => j.userOutcome === "pending" && (j.side === "buy" ? BUY_TRANSIT.has(j.state) && now - j.seenAt > TRANSIT_BUY_MS : ["ACCEPTED", "FILL_SENT"].includes(j.state) && now - j.seenAt > TRANSIT_SELL_MS));
}
/** W10i: swaps whose quote this server never issued (only the quote key's holder can make one). */
export const foreignSwaps = (swaps: readonly SwapFact[]) => swaps.filter((x) => !x.issued);

// ───────────────────────────── one cycle ─────────────────────────────

export async function fastWatchPass(io: FastWatchIo, prev: FastWatchState): Promise<FastWatchResult> {
  const now = io.now(), alarms: FastAlarm[] = [], unread: string[] = [], actions: FastWatchResult["actions"] = [];
  const state: FastWatchState = { ...prev, shortSince: { ...prev.shortSince }, mismatches: prev.mismatches.filter((t) => now - t < 3_600_000), samples: prev.samples.filter((s) => now - s.at <= 3_600_000), alarmed: { ...prev.alarmed } };
  let fastOff: string | null = null, buysOff = false, sellsOff = false, kill: string | null = null;
  const tickersOff: string[] = [];
  const off = (why: string) => { fastOff ??= why; };
  const read = async <T>(name: string, f: () => Promise<T | null>): Promise<T | null> => { const v = await f().catch(() => null); if (v === null) unread.push(name); return v; };

  const [tickers, usdc, fills, lanes, digest, allow, jobs, ledger, beat] = await Promise.all([
    read("tickers", () => io.tickers()), read("escrow", () => io.escrowUsdc()), read("fills", () => io.fills()), read("lanes", () => io.lanes()), read("config", () => io.configDigest()),
    read("allowances", () => io.allowances()), read("jobs", () => io.jobs()), read("ledger", () => io.ledger()),
    read("beat", async () => { const b = await io.store.get<FastBeat>(K.beat); return b.read ? b.v ?? ({ at: 0 } as FastBeat) : null; }),
  ]);

  // W1, W2, W4 (tokens), W18: per ticker
  for (const t of tickers ?? []) {
    const short = backingShort(t);
    if (short === null) unread.push(`backing:${t.ticker}`);
    else if (short > 0n) {
      const since = (state.shortSince[t.ticker] ??= now);
      if (now - since >= BACKING_CONFIRM_MS) { tickersOff.push(t.ticker); alarms.push({ key: `fast:backing:${t.ticker}`, level: "page", text: `${t.ticker}: S- supply is above its backing by ${short} raw units (confirmed over ${BACKING_CONFIRM_MS / 1000} s). Fast quotes for it are off.` }); }
    } else delete state.shortSince[t.ticker];
    if (t.escrowTokens !== null && t.openTokens !== null && t.inventory !== null && escrowShort(t.escrowTokens, t.openTokens + (t.inventory ?? 0n)) > 0n) {
      off("escrow token shortfall");
      kill ??= "the escrow holds fewer S- tokens than it owes";
      alarms.push({ key: `fast:escrow:${t.ticker}`, level: "page", text: `${t.ticker}: the escrow holds fewer S- tokens than its open sell orders.` });
      actions.push({ type: "pause_escrow", done: false });
    }
    if (t.atRest6 !== null && t.atRest6 > REST_DUST_6) alarms.push({ key: `fast:rest:${t.ticker}`, level: "warn", text: `${t.ticker}: stock worth more than $5 is sitting on the solver's Robinhood side.` });
    if (t.room && t.maxSaleTokens !== null && !t.room.paused && t.room.available + t.room.availableSale < t.maxSaleTokens) alarms.push({ key: `fast:room:${t.ticker}`, level: "info", text: `${t.ticker}: release room is under one maximum sale; fast sells are refused until it refills.` });
  }
  // W4: escrow USDC. Only a shortfall acts.
  if (usdc && escrowShort(usdc.balance, usdc.open + usdc.fees + (usdc.inventory ?? 0n)) > 0n) {
    off("escrow USDC shortfall");
    kill ??= "the escrow holds less USDC than it owes";
    alarms.push({ key: "fast:escrow:usdc", level: "page", text: "The escrow holds less USDC than its open buy orders and accrued fees." });
    if (!actions.some((a) => a.type === "pause_escrow")) actions.push({ type: "pause_escrow", done: false });
  }
  // W3, W10, W16: the pinned solver's own fills
  if (fills && jobs) {
    const bad = fillMismatches(fills, jobs);
    for (const f of bad) { if (!state.alarmed[`mm:${f.tx}`]) { state.mismatches.push(now); state.alarmed[`mm:${f.tx}`] = now; } }
    if (bad.length) alarms.push({ key: "fast:mismatch", level: "page", text: `${bad.length} fill(s) on chain are not in the solver's journal.` });
    if (state.mismatches.length >= MISMATCH_KILL) kill ??= "three fills in an hour that the journal can't explain";
    const m = atMinimumCount(fills);
    if (m.of >= AT_MIN_WINDOW && m.n >= AT_MIN_KILL) kill ??= "buys keep delivering exactly the signed minimum";
    const gone = reorged(fills);
    if (gone.length) { off("a landed fill is no longer on chain"); alarms.push({ key: "fast:reorg", level: "page", text: `${gone.length} fill(s) the journal calls landed are not on chain any more.` }); }
  }
  // W5, W17: quoted orders only
  if (jobs) {
    for (const j of stuckJobs(jobs, Math.floor(now / 1000))) {
      alarms.push({ key: `fast:stuck:${j.id}`, level: "warn", text: `Order ${j.id} is past its deadline and unresolved: sending its refund.` });
      actions.push({ type: "refund", id: j.id, escrow: j.escrow, done: false });
    }
    const late = undeliveredLocks(jobs, now);
    if (late.length) alarms.push({ key: "fast:lock", level: "page", text: `${late.length} purchase(s) have a lock that is neither delivered nor unwound after ${LOCK_UNDELIVERED_MS / 1000} s.` });
    // W6
    const slow = inTransitTooLong(jobs, now);
    if (slow.length) alarms.push({ key: "fast:transit", level: "warn", text: `${slow.length} fast order(s) in transit longer than ${TRANSIT_BUY_MS / 1000} s (buy) or ${TRANSIT_SELL_MS / 1000} s to the seller's payment.` });
  }
  // W10i: instant swaps. A swap of a quote this server never issued can only come from the quote key: kill, key off, pause.
  if (io.swaps) {
    const sw = await read("swaps", () => io.swaps!());
    if (sw) {
      const foreign = foreignSwaps(sw);
      if (foreign.length) {
        kill ??= "an instant swap used a quote this server never issued (the quote key is compromised)";
        off("quote key compromised");
        alarms.push({ key: "fast:quotekey", level: "page", text: `${foreign.length} instant swap(s) used a quote STARKPad never issued: the quote key is compromised. Kill switch set; switching the quote key off and pausing the escrow.` });
        actions.push({ type: "void_quotes", done: false }, { type: "quote_key_off", done: false }, { type: "pause_escrow", done: false });
      }
      // build notes 9.10: a swap priced outside the reference by more than the band = the band is wrong (a gap):
      // kill, void every signed quote and zero the quote key (no pause unless the order path is involved)
      const far = sw.filter((x) => x.offBps !== null && x.offBps > SWAP_OFF_PAGE_BPS);
      if (far.length) {
        kill ??= "an instant swap was priced far from the market price (the band is wrong)";
        off("instant price gap");
        alarms.push({ key: "fast:swapprice", level: "page", text: `${far.length} instant swap(s) priced more than ${SWAP_OFF_PAGE_BPS / 100}% against STARKPad versus the market price (${far.slice(0, 3).map((x) => x.ticker).join(", ")}). Kill switch set; voiding quotes and switching the quote key off.` });
        if (!actions.some((a) => a.type === "void_quotes")) actions.push({ type: "void_quotes", done: false }, { type: "quote_key_off", done: false });
      }
    }
  }
  // W11: the canary quote per ticker; a failure turns fast quotes off (reversible) and pages
  if (io.canary) {
    const cs = await read("canary", () => io.canary!());
    for (const c of cs ?? []) if (c.status === "fail") { off(`canary failed for ${c.ticker}`); alarms.push({ key: `fast:canary:${c.ticker}`, level: "page", text: `${c.ticker}: the canary quote failed (${c.why}). Fast quotes are off until it passes.` }); }
  }
  // W7: validator freshness
  if (lanes) { if (!lanes.rhsn) { buysOff = true; sellsOff = true; } if (!lanes.snrh) sellsOff = true; } else { buysOff = true; sellsOff = true; }
  // W12 / W13: config drift (only the owner's keys can change it: off, and a page)
  if (digest !== null) { if (state.baseline === null) state.baseline = digest; else if (digest !== state.baseline) { off("the escrow's or the desk's configuration changed"); alarms.push({ key: "fast:config", level: "page", text: "The fast lane's on-chain configuration differs from the watchdog's baseline." }); } }
  // W9
  if (allow?.length) alarms.push({ key: "fast:allowance", level: "page", text: `Allowances that should not exist: ${allow.slice(0, 3).join("; ")}` });
  // W15: the solver's heartbeat
  const b = beat && beat.at > 0 ? beat : null;
  if (beat !== null && (!b || now - b.at > SOLVER_SILENT_MS)) { off("the solver's heartbeat is silent"); alarms.push({ key: "fast:beat", level: "page", text: "The fast lane solver has not reported for over 60 seconds." }); }
  // W8, W14: float and gas, from the heartbeat's own balances
  if (b) {
    const num = (s: string | null) => (s === null ? null : BigInt(s));
    const sn = num(b.snUsdc6), rh = num(b.rhUsdg6);
    if (sn !== null && rh !== null) {
      state.samples.push({ at: now, total6: String(sn + rh) });
      const plan = floatPlan({ sn6: sn, rh6: rh, moving: null, outsideSince: state.outsideSince, ordersInTransit: b.buysInFlight + b.sellsUnreleased, lastSweepAt: state.lastSweepAt, killed: !!b.killed, now });
      state.outsideSince = plan.outsideSince;
      for (const a of plan.actions) if (a.type === "alarm") alarms.push({ key: a.key, level: "warn", text: a.text });
      if (ledger && unexplainedDrop(state.samples, ledger, now) > DROP_KILL_6) kill ??= "the float fell more than $50 in an hour and the ledger doesn't explain it";
    }
    const g = gasPlan({ strk: num(b.strkRaw), eth: num(b.ethWei), strkBurnHour: num(b.strkBurnHour ?? "0") ?? 0n, ethBurnHour: num(b.ethBurnHour ?? "0") ?? 0n, strkRefillsToday: b.strkRefills ?? 0, ethRefillsToday: b.ethRefills ?? 0, killed: !!b.killed });
    if (g.buysOff) buysOff = true;
    if (g.sellsOff) sellsOff = true;
    for (const a of g.actions) if (a.type === "page") alarms.push({ key: a.key, level: "page", text: a.text });
  }
  // unknown inputs: never a pause, never a kill; after 8 cycles in a row, fast quotes go off
  state.unknown = unread.length ? state.unknown + 1 : 0;
  if (state.unknown >= UNKNOWN_CYCLES_OFF) { off("the watchdog can't read its inputs"); alarms.push({ key: "fast:unread", level: "page", text: `The fast lane watchdog could not read ${unread.slice(0, 4).join(", ")} for ${state.unknown} cycles: fast quotes are off.` }); }

  // the kill switch first: a guardian action is never taken without it
  if (kill) { await setKill(io.store, kill, "watchdog", now).catch(() => {}); alarms.push({ key: "fast:kill", level: "page", text: `Fast lane kill switch set by the watchdog: ${kill}.` }); }
  const killed = !!kill || (await io.store.get(K.kill).then((r) => !!r.v, () => false));
  // actions through the caller's senders (absent = reported only). A guardian action also needs the kill switch on.
  for (const a of actions) {
    try {
      if (a.type === "pause_escrow" && io.pauseEscrow && killed) { a.ref = await io.pauseEscrow(); a.done = true; }
      if (a.type === "quote_key_off" && io.quoteKeyOff && killed) { a.ref = await io.quoteKeyOff(); a.done = true; }
      if (a.type === "void_quotes" && io.voidQuotes && killed) { a.ref = await io.voidQuotes(); a.done = true; }
      if (a.type === "refund" && io.refund && a.id && a.escrow) { a.ref = await io.refund(a.escrow, a.id); a.done = true; }
    } catch { a.done = false; }
    if (!a.done && a.type !== "refund") alarms.push({ key: `fast:action:${a.type}`, level: "page", text: `The watchdog could not ${a.type === "pause_escrow" ? "pause the escrow" : a.type === "void_quotes" ? "void the signed quotes (void_quotes, hot or cold)" : "switch the quote key off"} itself: DO IT BY HAND.` });
  }
  const row: FastWatchRow = { at: now, fastOff, buysOff, sellsOff, tickersOff, alarms: alarms.length };
  await io.store.set(K.watch, row, 3_600).catch(() => {});
  for (const k of Object.keys(state.alarmed)) if (now - state.alarmed[k] > 3_600_000) delete state.alarmed[k];
  return { state, row, alarms, kill, actions, unread };
}
export { BAND_ALARM_MS, GAS, FAST };

// ───────────────────────────── the hook the route B watchdog calls ─────────────────────────────

let hookState: FastWatchState | null = null;
/** One fast-lane cycle with the live readers. Does nothing (and imports nothing live) while the lane is off. */
export async function fastWatchHook(notify?: (a: FastAlarm) => Promise<void>): Promise<FastWatchResult | null> {
  if (process.env.STARKNET_STOCK_FAST !== "1") return null;
  const live = await import("./stockFastLive");
  const io = live.liveWatchIo();
  if (!io) return null;
  hookState ??= (await io.store.get<FastWatchState>("snf:watchstate")).v ?? emptyFastWatchState();
  const r = await fastWatchPass(io, hookState);
  hookState = r.state;
  await io.store.set("snf:watchstate", r.state, 86_400).catch(() => {});
  if (notify) for (const a of r.alarms) await notify(a).catch(() => {});
  return r;
}
