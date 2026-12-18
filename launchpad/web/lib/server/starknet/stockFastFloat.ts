import "server-only";
// STARKPad stocks fast lane (design S v2 §5.5, §5.8, §6.3): the solver's float. The ledger and its reconciliation, the
// ONE threshold set (rebalance below 0.7 T, alarm below 0.3 T or above 1.7 T, sweep only a surplus above 2.1 T), the
// gas levels with the runway rule, the refill plan, the checks a Relay quote must pass, and USDG parity.
// This module PLANS and LOGS. It moves nothing itself: `runFloatPlan` hands an action to an executor only when
// STOCK_FAST_EXECUTE_TRANSFERS=1 and an executor was given; otherwise every action is logged as "planned".
// Rule 8.0: a surplus is information; only a shortfall alarms or kills.
import type { Address } from "viem";
import { BOX_RELAY_TARGETS } from "../../starknet/stockRoute";
import { FAST } from "../../starknet/stockFast";

const USD = 1_000_000n;
const HOUR = 3_600_000;

// ───────────────────────────── ledger ─────────────────────────────

/** One booked fact. usdc6 / usdg6: the signed change of the Starknet USDC and the Robinhood USDG float it explains.
 *  result6: the realised result in dollars (6 dp), negative = a loss (unwinds, adverse sales, repairs). */
export interface LedgerEntry {
  at: number; id: string;
  kind: "buy_lock" | "buy_fill" | "sell_fill" | "sell_sold" | "unwind" | "repair" | "rebalance" | "gas" | "credit" | "inv_deposit" | "inv_withdraw" | "swap_buy" | "swap_sell" | "restock_lock" | "restock_mint" | "sweep";
  usdc6: string; usdg6: string; result6: string; note?: string;
  /** instant mode: the signed change of the escrow inventory this fact explains (USDC raw 6 dp; S- raw of `token`) */
  invUsdc6?: string; invTokens?: string; token?: string;
}
/** Realised losses in the last hour (a positive number of dollars, 6 dp). Gains don't offset: the limit is on losses. */
export function lossInHour(entries: readonly LedgerEntry[], now: number): bigint {
  let loss = 0n;
  for (const e of entries) if (now - e.at < HOUR && BigInt(e.result6) < 0n) loss += -BigInt(e.result6);
  return loss;
}
export const lossTripped = (entries: readonly LedgerEntry[], now: number, limit6: bigint = FAST.lossLimit6) => lossInHour(entries, now) > limit6;

export const SHORT_ALARM_6 = 1n * USD, SHORT_KILL_6 = 25n * USD, DROP_KILL_6 = 50n * USD;
export interface Reconciled { shortfall6: bigint; surplus6: bigint; action: "none" | "alarm" | "kill"; expected6: bigint }
/** One side's hot balance against the ledger's expectation. `pendingOut6`: what sends still in flight may already have
 *  taken (a buy's USDG, a sell's USDC): never counted as missing. A surplus only moves the expectation up ("unsolicited
 *  credit": anyone can send the hot addresses money) and does nothing else. */
export function reconcile(p: { expected6: bigint; actual6: bigint; pendingOut6: bigint }): Reconciled {
  if (p.actual6 >= p.expected6) return { shortfall6: 0n, surplus6: p.actual6 - p.expected6, action: "none", expected6: p.actual6 };
  const short = p.expected6 - p.pendingOut6 - p.actual6;
  if (short <= 0n) return { shortfall6: 0n, surplus6: 0n, action: "none", expected6: p.expected6 };
  return { shortfall6: short, surplus6: 0n, action: short > SHORT_KILL_6 ? "kill" : short > SHORT_ALARM_6 ? "alarm" : "none", expected6: p.expected6 };
}
export interface FloatSample { at: number; total6: string }
/** W8's last line: the total float fell more than $50 within an hour and the ledger doesn't explain it. */
export function unexplainedDrop(samples: readonly FloatSample[], entries: readonly LedgerEntry[], now: number): bigint {
  const inHour = samples.filter((s) => now - s.at <= HOUR).sort((a, b) => a.at - b.at);
  if (inHour.length < 2) return 0n;
  const first = inHour[0], last = inHour[inHour.length - 1];
  let explained = 0n;
  for (const e of entries) if (e.at > first.at && e.at <= last.at) explained += BigInt(e.usdc6) + BigInt(e.usdg6);
  const drop = BigInt(first.total6) + explained - BigInt(last.total6);
  return drop > 0n ? drop : 0n;
}

// ───────────────────────────── the one threshold set (spec §5.5) ─────────────────────────────

export const BAND = { rebalanceBelow: 70n, alarmBelow: 30n, alarmAbove: 170n, sweepAbove: 210n } as const; // percent of T
export const REBALANCE_MIN_6 = 200n * USD, BAND_ALARM_MS = 10 * 60_000, REBALANCE_STUCK_MS = 5 * 60_000, SWEEP_EVERY_MS = HOUR;
export type FloatSide = "starknet" | "robinhood";
export type FloatAction =
  | { type: "rebalance"; from: FloatSide; to: FloatSide; amount6: bigint; why: string }
  | { type: "sweep"; from: FloatSide; amount6: bigint; why: string }
  | { type: "alarm"; key: string; text: string };
export interface FloatState {
  /** each side: the hot balance plus dollars owed to it by orders in flight */
  sn6: bigint; rh6: bigint;
  /** a rebalance in flight (it counts as float) */
  moving: { amount6: bigint; since: number; to: FloatSide } | null;
  /** since when a side has been outside 0.3 T .. 1.7 T (null = inside) */
  outsideSince: number | null;
  ordersInTransit: number; lastSweepAt: number; killed: boolean; now: number; target6?: bigint;
}
const pct = (t: bigint, p: bigint) => (t * p) / 100n;
/** What the float needs now. The rebalancer has priority; the sweep takes only what is above the full target on BOTH
 *  sides; the alarm sits outside the band the rebalancer works in. */
export function floatPlan(s: FloatState): { actions: FloatAction[]; outsideSince: number | null } {
  const T = s.target6 ?? FAST.floatTarget6, actions: FloatAction[] = [];
  const short: FloatSide = s.sn6 <= s.rh6 ? "starknet" : "robinhood", long: FloatSide = short === "starknet" ? "robinhood" : "starknet";
  const lo = s.sn6 <= s.rh6 ? s.sn6 : s.rh6, hi = s.sn6 <= s.rh6 ? s.rh6 : s.sn6;
  const moving = s.moving?.amount6 ?? 0n;
  // a transfer in flight belongs to the side it is going to
  const loEff = s.moving && s.moving.to === short ? lo + moving : lo;
  const outside = loEff < pct(T, BAND.alarmBelow) || hi > pct(T, BAND.alarmAbove);
  const outsideSince = outside ? s.outsideSince ?? s.now : null;
  if (outside && outsideSince !== null && s.now - outsideSince > BAND_ALARM_MS) actions.push({ type: "alarm", key: "float:band", text: `A float side has been outside 0.3 to 1.7 of target for over 10 minutes (Starknet ${s.sn6}, Robinhood ${s.rh6}, raw 6 dp): the rebalancer is failing.` });
  if (s.moving && s.now - s.moving.since > REBALANCE_STUCK_MS) actions.push({ type: "alarm", key: "float:stuck", text: `A rebalance of ${s.moving.amount6} (raw 6 dp) has been in flight for over 5 minutes.` });
  if (s.killed) return { actions, outsideSince }; // no new rebalance or sweep starts under the kill switch
  if (!s.moving && lo < pct(T, BAND.rebalanceBelow)) {
    const amount6 = (hi - lo) / 2n;
    if (amount6 >= REBALANCE_MIN_6) actions.push({ type: "rebalance", from: long, to: short, amount6, why: `the ${short} side is under 0.7 of target` });
    return { actions, outsideSince };
  }
  const total = s.sn6 + s.rh6 + moving;
  if (!s.moving && s.ordersInTransit === 0 && s.now - s.lastSweepAt >= SWEEP_EVERY_MS && total > pct(T, BAND.sweepAbove) && lo >= T) {
    const over = total - 2n * T, room = hi - T, amount6 = over < room ? over : room;
    if (amount6 > 0n) actions.push({ type: "sweep", from: long, amount6, why: "the total float is above 2.1 targets and both sides are at target" });
  }
  return { actions, outsideSince };
}

// ───────────────────────────── gas (spec §5.8) ─────────────────────────────

const STRK = 10n ** 18n, ETH = 10n ** 18n;
export const GAS = {
  strk: { target: 600n * STRK, refill: 300n * STRK, buysOff: 75n * STRK, sellsOff: 20n * STRK, perRefillMax: 350n * STRK, maxPerHour: 171n * STRK },
  eth: { target: (3n * ETH) / 100n, refill: (12n * ETH) / 1000n, buysOff: (3n * ETH) / 1000n, sellsOff: ETH / 1000n, perRefillMax: (15n * ETH) / 1000n, maxPerHour: (69n * ETH) / 10_000n },
  refillsPerDay: 4, runwayPageHours: 4, slippageBps: 100,
  /** A buy fill estimated above this many STRK sets buys off until it falls. */
  buyFillMaxStrk: 6n * STRK,
} as const;
/** One reading of the gas balances (raw strings, 18 dp). */
export interface GasSample { at: number; strk: string; eth: string }
/** Burn per hour from the readings of the last hour: the sum of every DROP between consecutive readings (a refill or a
 *  donation raises the balance and is not burn), scaled to an hour when the readings span less than one (at least 10
 *  minutes of readings are needed; fewer = 0n and the runway rule's floor of a quarter of the maximum rate applies). */
export function burnPerHour(samples: readonly GasSample[], now: number): { strk: bigint; eth: bigint } {
  const xs = samples.filter((x) => now - x.at <= HOUR).sort((a, b) => a.at - b.at);
  if (xs.length < 2) return { strk: 0n, eth: 0n };
  const span = xs[xs.length - 1].at - xs[0].at;
  if (span < 10 * 60_000) return { strk: 0n, eth: 0n };
  let strk = 0n, eth = 0n;
  for (let i = 1; i < xs.length; i++) {
    const ds = BigInt(xs[i - 1].strk) - BigInt(xs[i].strk), de = BigInt(xs[i - 1].eth) - BigInt(xs[i].eth);
    if (ds > 0n) strk += ds;
    if (de > 0n) eth += de;
  }
  return { strk: (strk * BigInt(HOUR)) / BigInt(span), eth: (eth * BigInt(HOUR)) / BigInt(span) };
}
/** Gas refills booked in the last 24 hours, per token (ledger kind "gas", note "STRK" / "ETH"). */
export function refillsToday(entries: readonly LedgerEntry[], now: number): { strk: number; eth: number } {
  const day = entries.filter((e) => e.kind === "gas" && now - e.at < 86_400_000);
  return { strk: day.filter((e) => e.note === "STRK").length, eth: day.filter((e) => e.note === "ETH").length };
}
export interface GasState { strk: bigint | null; eth: bigint | null; strkBurnHour: bigint; ethBurnHour: bigint; strkRefillsToday: number; ethRefillsToday: number; killed: boolean }
export type GasAction = { type: "refill"; token: "STRK" | "ETH"; amount: bigint; why: string } | { type: "page"; key: string; text: string };
export interface GasVerdict { buysOff: boolean; sellsOff: boolean; runwayH: { strk: number | null; eth: number | null }; actions: GasAction[] }
const runway = (bal: bigint, burn: bigint, maxRate: bigint) => { const rate = burn > maxRate / 4n ? burn : maxRate / 4n; return Number((bal * 100n) / rate) / 100; };
/** Gas levels, the runway (W14) and the refill plan. An unread balance is "off" for both sides (fail closed). */
export function gasPlan(s: GasState): GasVerdict {
  const actions: GasAction[] = [];
  const one = (token: "STRK" | "ETH", bal: bigint | null, burn: bigint, refills: number, L: typeof GAS.strk | typeof GAS.eth) => {
    if (bal === null) return { buysOff: true, sellsOff: true, hours: null as number | null };
    const hours = runway(bal, burn, L.maxPerHour);
    if (bal < L.refill || hours < GAS.runwayPageHours) actions.push({ type: "page", key: `gas:${token}`, text: `The solver's ${token} is low: about ${hours} hours of runway.` });
    if (bal < L.refill && !s.killed && refills < GAS.refillsPerDay) {
      const want = L.target - bal, amount = want > L.perRefillMax ? L.perRefillMax : want;
      actions.push({ type: "refill", token, amount, why: `${token} is under the refill level` });
    }
    return { buysOff: bal < L.buysOff, sellsOff: bal < L.sellsOff, hours };
  };
  const a = one("STRK", s.strk, s.strkBurnHour, s.strkRefillsToday, GAS.strk), b = one("ETH", s.eth, s.ethBurnHour, s.ethRefillsToday, GAS.eth);
  return { buysOff: a.buysOff || b.buysOff, sellsOff: a.sellsOff || b.sellsOff, runwayH: { strk: a.hours, eth: b.hours }, actions };
}

// ───────────────────────────── rails (spec §5.5) ─────────────────────────────

/** The steps of one rebalance, in order, with the recipient each leg must name (the solver's own constants). */
export function rebalanceSteps(a: Extract<FloatAction, { type: "rebalance" }>, own: { sn: string; arc: Address; rh: Address }): { leg: string; rail: string; amount6: bigint; recipient: string }[] {
  return a.from === "starknet"
    ? [{ leg: "Starknet USDC to Arc", rail: "CCTP V2 fast", amount6: a.amount6, recipient: own.arc }, { leg: "Arc USDC to Robinhood USDG", rail: "Relay", amount6: a.amount6, recipient: own.rh }]
    : [{ leg: "Robinhood USDG to Arc USDC", rail: "Relay", amount6: a.amount6, recipient: own.arc }, { leg: "Arc USDC to Starknet", rail: "CCTP V2", amount6: a.amount6, recipient: own.sn }];
}
/** The Relay contracts a rebalance may deposit into (route A's RELAY_A / RELAY_B pins). */
export const RELAY_TARGETS: readonly string[] = BOX_RELAY_TARGETS;
/** A Relay quote is accepted only if its deposit target is a pinned Relay contract and the recipient found in its
 *  calldata is the solver's own constant (review L7). null = accepted. */
export function relayQuoteProblem(q: { to?: string | null; data?: string | null }, recipient: Address): string | null {
  const to = (q.to ?? "").toLowerCase(), data = (q.data ?? "").toLowerCase();
  if (!RELAY_TARGETS.some((t) => t.toLowerCase() === to)) return "The deposit target isn't one of Relay's pinned contracts.";
  if (!/^0x[0-9a-f]*$/.test(data) || !data.includes(recipient.toLowerCase().slice(2))) return "The recipient in the calldata isn't the solver's own address.";
  return null;
}
export const PARITY_MAX_BPS = 40;
/** USDG parity (spec §6.3): the all-in cost of pricing $500 of USDG into USDC through the rebalance rail. Above 40 bps
 *  (or unreadable) buys are off: the Robinhood float is then worth less than its face. */
export const parityBuysOff = (costBps: number | null) => costBps === null || !Number.isFinite(costBps) || costBps > PARITY_MAX_BPS;

// ───────────────────────────── running a plan ─────────────────────────────

export const transfersEnabled = () => process.env.STOCK_FAST_EXECUTE_TRANSFERS === "1";
export interface FloatExecutor { rebalance?(a: Extract<FloatAction, { type: "rebalance" }>): Promise<string>; sweep?(a: Extract<FloatAction, { type: "sweep" }>): Promise<string>; refill?(a: Extract<GasAction, { type: "refill" }>): Promise<string> }
/** Log every action; execute one only with the env flag AND an executor for it. Returns what happened to each. */
export async function runFloatPlan(actions: readonly (FloatAction | GasAction)[], o: { log(row: Record<string, unknown>): void; alarm(a: { key: string; level: "page" | "warn"; text: string }): Promise<void>; exec?: FloatExecutor; enabled?: boolean }): Promise<{ type: string; outcome: "planned" | "executed" | "failed" | "alarmed" }[]> {
  const on = o.enabled ?? transfersEnabled(), out: { type: string; outcome: "planned" | "executed" | "failed" | "alarmed" }[] = [];
  for (const a of actions) {
    if (a.type === "alarm" || a.type === "page") { await o.alarm({ key: a.key, level: a.type === "page" ? "page" : "warn", text: a.text }).catch(() => {}); out.push({ type: a.type, outcome: "alarmed" }); continue; }
    const row: Record<string, unknown> = { ev: "float_action", type: a.type, why: a.why, amount: String("amount6" in a ? a.amount6 : a.amount), ...("from" in a ? { from: a.from } : {}), ...("token" in a ? { token: a.token } : {}) };
    const run = a.type === "rebalance" ? o.exec?.rebalance : a.type === "sweep" ? o.exec?.sweep : o.exec?.refill;
    if (!on || !run) { o.log({ ...row, outcome: "planned" }); out.push({ type: a.type, outcome: "planned" }); continue; }
    try { const ref = await (run as (x: typeof a) => Promise<string>)(a); o.log({ ...row, outcome: "executed", ref }); out.push({ type: a.type, outcome: "executed" }); }
    catch (e) { o.log({ ...row, outcome: "failed", error: String((e as Error)?.message ?? e).slice(0, 160) }); out.push({ type: a.type, outcome: "failed" }); }
  }
  return out;
}

// ───────────────────────────── the guarded executor (STOCK_FAST_EXECUTE_TRANSFERS) ─────────────────────────────

/** Hard caps of the executor, whatever the plan asks: per action and per rolling 24 h, in dollars (6 dp) or raw gas. */
export const EXEC_CAPS = {
  sweepPerAction6: 5_000n * 1_000_000n, sweepPerDay6: 20_000n * 1_000_000n,
  rebalancePerAction6: 5_000n * 1_000_000n, rebalancePerDay6: 20_000n * 1_000_000n,
  refillsPerDay: 4,
} as const;
/** The only addresses money may go to: the solver's own accounts and the configured sweep wallets. */
export interface OwnAddresses { snSolver: string; rhSolver: string; snSweep: string | null; rhSweep: string | null; arc: string | null }
/** What a raw sender must be told: exactly which address receives, so the guard can check it before anything moves. */
export interface RawExecutor {
  sweep?(a: { from: FloatSide; amount6: bigint; to: string }): Promise<string>;
  rebalance?(a: { from: FloatSide; to: FloatSide; amount6: bigint; recipients: string[] }): Promise<string>;
  refill?(a: { token: "STRK" | "ETH"; amount: bigint; to: string }): Promise<string>;
}
const lc = (s: string) => { try { return s.startsWith("0x") && s.length > 44 ? "0x" + BigInt(s).toString(16) : s.toLowerCase(); } catch { return s.toLowerCase(); } };
/** Wrap a raw sender so it can only pay the configured own addresses, within EXEC_CAPS; every refusal throws (the
 *  plan runner books it as failed and the action stays planned). `spent` is the caller's rolling 24 h memory. */
export function guardedExecutor(raw: RawExecutor, own: OwnAddresses, spent: { at: number; type: string; amount: bigint }[], now: () => number): FloatExecutor {
  const ownSet = new Set([own.snSolver, own.rhSolver, own.snSweep, own.rhSweep, own.arc].filter((x): x is string => !!x).map(lc));
  const mustOwn = (to: string) => { if (!ownSet.has(lc(to))) throw new Error("The recipient isn't one of the configured own addresses."); };
  const day = (type: string) => { const t = now(); for (let i = spent.length - 1; i >= 0; i--) if (t - spent[i].at >= 86_400_000) spent.splice(i, 1); return spent.filter((x) => x.type === type); };
  const take = (type: string, amount: bigint, per: bigint, perDay: bigint) => {
    if (amount <= 0n || amount > per) throw new Error(`The ${type} is above its per-action cap.`);
    if (day(type).reduce((a, x) => a + x.amount, 0n) + amount > perDay) throw new Error(`The ${type} would pass its daily cap.`);
  };
  const out: FloatExecutor = {};
  if (raw.sweep) out.sweep = async (a) => {
    const to = a.from === "starknet" ? own.snSweep : own.rhSweep;
    if (!to) throw new Error("No sweep wallet is configured for that side.");
    mustOwn(to); take("sweep", a.amount6, EXEC_CAPS.sweepPerAction6, EXEC_CAPS.sweepPerDay6);
    const ref = await raw.sweep!({ from: a.from, amount6: a.amount6, to });
    spent.push({ at: now(), type: "sweep", amount: a.amount6 });
    return ref;
  };
  if (raw.rebalance) out.rebalance = async (a) => {
    if (!own.arc) throw new Error("No own Arc address is configured for the rebalance rail.");
    const steps = rebalanceSteps(a, { sn: own.snSolver, arc: own.arc as Address, rh: own.rhSolver as Address });
    for (const s of steps) mustOwn(s.recipient);
    take("rebalance", a.amount6, EXEC_CAPS.rebalancePerAction6, EXEC_CAPS.rebalancePerDay6);
    const ref = await raw.rebalance!({ from: a.from, to: a.to, amount6: a.amount6, recipients: steps.map((s) => s.recipient) });
    spent.push({ at: now(), type: "rebalance", amount: a.amount6 });
    return ref;
  };
  if (raw.refill) out.refill = async (a) => {
    const to = a.token === "STRK" ? own.snSolver : own.rhSolver;
    mustOwn(to);
    const L = a.token === "STRK" ? GAS.strk : GAS.eth;
    if (a.amount <= 0n || a.amount > L.perRefillMax) throw new Error("The refill is above its per-action cap.");
    if (day(`refill:${a.token}`).length >= EXEC_CAPS.refillsPerDay) throw new Error("The refill would pass its daily count.");
    const ref = await raw.refill!({ token: a.token, amount: a.amount, to });
    spent.push({ at: now(), type: `refill:${a.token}`, amount: a.amount });
    return ref;
  };
  return out;
}
