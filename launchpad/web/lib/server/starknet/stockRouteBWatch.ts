import "server-only";
// STARKPad stock route B, the WATCHDOG (web audit M9 "Ops specs", Starknet audit M2, EVM audit L-1 and L-2). A second
// process (scripts/stock-route-b-watchdog.mjs) that holds only the pause key. Once a minute it checks:
//   backing     per ticker (and USDG): S- total_supply on Starknet <= RhStockRoute.backing(token) on Robinhood Chain
//   validators  both lanes' freshness (lib/starknet/stockRouteBSafety.ts)
//   keeper      the keeper worker's heartbeat, its ETH on Robinhood Chain, the Starknet relayer's STRK
//   orders      unfinished orders more than 10 minutes past their deadline
//   rescues     every RescueRequested on the route: the same request must have been dispatched on Starknet by that user
//   config      owner / pendingOwner / guardian / pauser / keeper list / venues against the recorded baseline
//   itself      three read rounds failed in a row = new orders are held
// What may PAUSE (SStockGuardIsm.pause, with the pause key): a real backing shortfall seen on two passes in a row, read
// at pinned blocks (audit round 2 M-3a: supply at Starknet block S, backing at a Robinhood block at or after S's time),
// and only once per distinct gap (M-3b: a guardian unpause of the watchdog's own pause is an acknowledgement; it pauses
// again only for a new or larger gap, or after its pause ran out). A config change no longer pauses (a pause does
// nothing against a rogue keeper or venue and blocks the users' rescues): it sets the sticky hold, switches the keeper
// off (the kill row) and pages. With the pause key it also VETOES a rescue request no Starknet dispatch matches by
// message id, 30 minutes before it may run (M-3d). Nothing a stranger can cause for free pauses anything
// (docs/audit/STOCKS_SPEC_S_REVIEW.md H1): a token sent to a router or a box only RAISES backing; a rescue request can
// be made by anyone for their own order, so it alarms and never pauses; validator, keeper and order problems alarm and
// hold new orders. Every check is a pure function over a mockable `WatchIo` (scripts/stock-route-b-safety.test.mjs).
//
// Contract behaviour this depends on (launchpad/contracts/src/stockroute, read 2026-12-11; re-check after a redeploy):
//   RhStockRoute.backing(token) = the collateral router's balance minus its LP assets; owner(), pendingOwner(),
//   guardian(), keepers(), routeCount(), venue(id), event RescueRequested(box, snUser, kind, action, payTo, lsId, ..., seq, notBefore);
//   SStockGuardIsm.owner(), pendingOwner(), guardian(), pauser(), paused(), MAX_PAUSE(), pause(until) callable by the
//   pauser and never shortening a pause, events Consumed / ConsumedSale(router, amount, left) on every release.
import type { Address, Hex } from "viem";
import type { KeeperBeat } from "./stockRouteBGuard";
import { BEAT_STALE_MS } from "./stockRouteBGuard";
import { laneText, type LaneId, type LaneView } from "../../starknet/stockRouteBSafety";

// ───────────────────────────── thresholds (one place) ─────────────────────────────

export const WATCH_EVERY_MS = 60_000;
/** A backing shortfall at or under this is rounding, not a loss: 0.001 of a token. */
export const dustOf = (decimals: number) => 10n ** BigInt(Math.max(0, decimals - 3));
/** A shortfall must be seen on this many passes in a row before the route is paused. */
export const SHORT_PASSES = 2;
/** Both chains' heads must be this fresh for a backing read to count (else the round is unread, not a violation). */
export const HEAD_MAX_AGE_S = { rh: 90, sn: 180 };
/** Releases on Robinhood Chain inside this window are looked at for the in-flight allowance (audit round 2 M-3c: only
 *  those whose message id Starknet dispatched AFTER the supply read's block count; a forged release never does). */
export const RELEASE_LOOKBACK_S = 600;
/** Audit round 2 M-3d: an unmatched rescue request is vetoed this long before it may run (its notBefore). */
export const VETO_BEFORE_S = 1_800;
/** Audit round 2 M-3e: every venue id the route can hold (uint8). */
export const VENUE_IDS = 256;
export const MIN_KEEPER_ETH_WEI = 3_000_000_000_000_000n; // 0.003 ETH
export const MIN_RELAYER_STRK_RAW = 20n * 10n ** 18n; // 20 STRK
export const STUCK_AFTER_S = 600;
export const READ_FAILS_HOLD = 3;
/** Passes in a row with no reference price before the quotes alarm pages (about 3 minutes). */
export const NO_PRICE_PASSES = 3;
/** The pause the watchdog asks for (the contract caps it at MAX_PAUSE; the guardian or the owner lifts it). */
export const PAUSE_FOR_S = 3 * 86_400;
/** The same alarm is sent again only after this long. */
export const REALARM_MS = 30 * 60_000;
/** Audit round 3 R3-4: Starknet rescue dispatches are remembered this long (RESCUE_DELAY_EVM of the kit, 12 h, plus
 *  7 days: a user who dispatched on Starknet and self-relays days later still matches), and a first run (or a reset
 *  state) scans back this far. */
export const SN_RESCUE_KEEP_S = 12 * 3_600 + 7 * 86_400;
/** Audit round 3 R3-4: the Starknet rescue scan reads at most this many blocks per pass and keeps a cursor (it halves
 *  after a failed read, down to SN_SCAN_MIN_BLOCKS, and grows back after a good one). */
export const SN_SCAN_BLOCKS = 5_000, SN_SCAN_MIN_BLOCKS = 50;
/** Used when the Starknet block time can't be read: the back-scan then covers at least SN_RESCUE_KEEP_S. */
const SN_BLOCK_S_FALLBACK = 1;
/** Audit round 3 R3-4: the commands a person runs (named in every alarm that needs one). */
export const ACK_BASELINE_CMD = "node --experimental-strip-types scripts/stock-route-b-watchdog.mjs --ack-baseline";
export const ACK_DRIFT_CMD = "node --experimental-strip-types scripts/stock-route-b-watchdog.mjs --ack-drift";
export const KEEPER_RESUME_CMD = "node --experimental-strip-types scripts/stock-route-b-keeper.mjs --resume";

// ───────────────────────────── what it reads ─────────────────────────────

export interface WatchTicker { ticker: string; token: Address; router: Address; sToken: string; decimals: number }
export interface WatchOrder { hash: string; side: "buy" | "sell"; state: string; final: boolean; deadlineS: number; atBox: boolean }
/** `id`: the Hyperlane message id the request was delivered under (ProcessId in its transaction); `notBefore`: when it
 *  may run (unix s). Both optional for older reads: then the field key (rescueKey) matches and nothing is vetoed. */
export interface RescueEvent { box: string; snUser: string; action: number; payTo: string; lsId: string; seq: string; block: bigint; tx: string; id?: string; notBefore?: number }
/** Audit round 3 R3-4: the request's message looked up on Starknet BY ITS ID (not from the scan): true = Starknet's
 *  mailbox dispatched exactly that message; false = it definitely never did (its nonce is past the mailbox's count,
 *  or that nonce carried another message); null = can't tell (then nothing is vetoed and a person is paged). */
export type SnDispatched = boolean | null;
/** A rescue request as Starknet dispatched it (the mailbox's Dispatch to the route, body decoded; `id` its message id). */
export interface SnRescue { sender: string; action: number; payTo: string; lsId: string; seq: string; id?: string }
/** A release on Robinhood Chain (Consumed / ConsumedSale) with the message id it delivered (ProcessId, same tx). */
export interface Release { amount: bigint; id: string | null }
export interface ConfigSnapshot {
  routeOwner: string; routePendingOwner: string; routeGuardian: string; keepers: string[];
  /** RhStockRoute.routeCount(): routes deployed so far (add-only, owner-only). Absent in a baseline recorded before
   *  the contract exposed it: then the first read after is taken as the baseline's. */
  routeCount?: number;
  /** every venue slot that is set: "id:router:approveTarget:kind:enabled" */
  venues: string[];
  guardOwner: string; guardPendingOwner: string; guardGuardian: string; guardPauser: string;
  /** Audit round 2 M-3e: every other setting that changes what can leave the route (maxLsDeposit, feeBps, each lane,
   *  each router's bucket and reserve capacity, share, queued loosen), as "name" -> value text. Absent in an old
   *  baseline: then the first read after is taken as the baseline's. */
  params?: Record<string, string>;
}
export interface Alarm { key: string; level: "page" | "warn" | "info"; text: string }
export interface WatchState {
  rhBlock: string | null; snBlock: number | null;
  short: Record<string, number>;
  baseline: ConfigSnapshot | null;
  readFails: number;
  /** rescue requests seen on Robinhood Chain and not yet matched: key -> first seen (ms) */
  rescues: Record<string, { ev: Omit<RescueEvent, "block"> & { block: string }; at: number; alarmed: boolean; checked?: "never" | "unknown" }>;
  /** rescue requests seen dispatched on Starknet: key -> seen (ms) */
  snRescues: Record<string, number>;
  alarmed: Record<string, number>;
  pausedAt: number | null;
  /** Audit round 2 M-3b: the pause the watchdog asked for (unix s) and the gaps it paused for (ticker -> raw gap). An
   *  unpause before that time is a person's acknowledgement of exactly those gaps. */
  pausedUntil?: number | null; pausedGaps?: Record<string, string>;
  /** Audit round 2 M-3d: rescue requests this watchdog vetoed (key -> veto transaction). */
  vetoed?: Record<string, string>;
  /** the holds this watchdog set that clear by themselves, and the ones only a person clears */
  hold: { reason: string; sticky: boolean } | null;
  /** Audit round 3 R3-4: false = a baseline was recorded and no person has confirmed it yet (ACK_BASELINE_CMD); new
   *  orders are held until then. Absent = confirmed (or recorded before this rule). */
  baselineAcked?: boolean;
  /** Audit round 3 R3-4: the Starknet rescue scan's current chunk (blocks per pass). */
  snChunk?: number;
  /** 2026-12-19: passes in a row each stock had no reference price (quotes refused), ticker -> count. */
  noPrice?: Record<string, number>;
}
export const emptyWatchState = (): WatchState => ({ rhBlock: null, snBlock: null, short: {}, baseline: null, readFails: 0, rescues: {}, snRescues: {}, alarmed: {}, pausedAt: null, hold: null });

export interface WatchIo {
  now(): number;
  rhHead(): Promise<{ block: bigint; timeS: number }>;
  snHead(): Promise<{ block: number; timeS: number }>;
  /** S- total_supply on Starknet. */
  supply(sToken: string): Promise<bigint>;
  /** RhStockRoute.backing(token). */
  backing(token: Address): Promise<bigint>;
  /** S- total_supply at Starknet block `snBlock` (pinned: audit round 2 M-3a). */
  supplyAt?(sToken: string, snBlock: number): Promise<bigint>;
  /** RhStockRoute.backing(token) at Robinhood block `rhBlock`. */
  backingAt?(token: Address, rhBlock: bigint): Promise<bigint>;
  /** A Starknet block's timestamp (to pick a Starknet block at or before the Robinhood one). */
  snBlockTime?(block: number): Promise<number>;
  /** Releases from `router` in the last `windowS` seconds up to block `head`, each with its message id. */
  releases(router: Address, windowS: number, head: bigint): Promise<Release[]>;
  /** Which of `ids` Starknet's mailbox dispatched AFTER block `snBlock` (in flight across the two reads). */
  dispatchedAfter(ids: string[], snBlock: number): Promise<Set<string>>;
  lane(lane: LaneId): Promise<LaneView>;
  beat(): Promise<{ v: KeeperBeat | null; read: boolean }>;
  /** Gas, read from the chains for the addresses the keeper's heartbeat names (null = unread). */
  gas(b: KeeperBeat): Promise<{ ethWei: bigint | null; strkRaw: bigint | null }>;
  orders(): Promise<WatchOrder[]>;
  rescueRequests(from: bigint, to: bigint): Promise<RescueEvent[]>;
  /** Audit round 3 R3-4: look the request up on Starknet by its message id before any veto (SnDispatched). Absent
   *  (older test doubles): the scan's "not found" stands. */
  snDispatched?(ev: Omit<RescueEvent, "block"> & { block: string }): Promise<SnDispatched>;
  snRescues(from: number, to: number): Promise<SnRescue[]>;
  config(): Promise<ConfigSnapshot>;
  paused(): Promise<boolean>;
  /** Pause the guard until `untilS`. null = no pause key in this process (alarm only). Never logs the key. */
  pause(untilS: bigint): Promise<Hex | null>;
  /** The pause (or veto) transaction's receipt: the alarm says PAUSED only on success (audit round 2 M-3). */
  txReceipt?(hash: Hex): Promise<"success" | "reverted" | null>;
  /** RhStockRoute.vetoRescue(box) with the pause key (null = no key). */
  veto?(box: Address): Promise<Hex | null>;
  /** SStockGuardIsm.reserveOpen(): no keeper announced for 7 days, every release may use the reserve. */
  reserveOpen?(): Promise<boolean>;
  /** Switch the keeper off (the kill row) with a reason (audit round 2 M-3b: config drift). */
  kill?(reason: string): Promise<void>;
  setHold(reason: string | null): Promise<void>;
  notify(a: Alarm): Promise<void>;
  /** 2026-12-19: would a quote for this stock find a reference price now (referenceReady)? null = closed by design.
   *  Absent (older test doubles) = not checked. */
  priceReady?(ticker: string, token: Address): Promise<boolean | null>;
}

// ───────────────────────────── the checks (pure) ─────────────────────────────

const lc = (s: string) => s.toLowerCase();
const fmt = (raw: bigint, decimals: number) => {
  const u = 10n ** BigInt(decimals), w = raw / u, f = (raw % u).toString().padStart(decimals, "0").slice(0, 6).replace(/0+$/, "");
  return f ? `${w}.${f}` : `${w}`;
};

/** Backing: how far supply is above backing once dust and the releases this pass can itself see are allowed for.
 *  `short` > 0 = a real shortfall. A token sent to the router by anyone only raises `backing`: it can't make one. */
export function backingCheck(p: { supply: bigint; backing: bigint; released: bigint; decimals: number }): { short: bigint; gap: bigint } {
  const gap = p.supply > p.backing ? p.supply - p.backing : 0n;
  const allow = dustOf(p.decimals) + (p.released > 0n ? p.released : 0n);
  return { gap, short: gap > allow ? gap - allow : 0n };
}

/** Keeper: heartbeat age, the kill switch, and gas. */
export function keeperCheck(p: { beat: KeeperBeat | null; read: boolean; now: number; ethWei: bigint | null; strkRaw: bigint | null }): Alarm[] {
  const out: Alarm[] = [];
  if (!p.read) return [{ key: "keeper:unread", level: "warn", text: "The keeper's heartbeat couldn't be read from the store." }];
  if (!p.beat) return [{ key: "keeper:none", level: "page", text: "The keeper has never written a heartbeat: it isn't running." }];
  const age = p.now - p.beat.at;
  if (age > BEAT_STALE_MS) out.push({ key: "keeper:stale", level: "page", text: `The keeper's last heartbeat is ${Math.round(age / 1000)} s old: it has stopped.` });
  if (p.beat.killed) out.push({ key: "keeper:killed", level: "warn", text: `The keeper's kill switch is on (${p.beat.killed}).` });
  if (p.ethWei === null) out.push({ key: "keeper:eth:unread", level: "warn", text: "The keeper's ETH on the stock chain couldn't be read." });
  else if (p.ethWei < MIN_KEEPER_ETH_WEI) out.push({ key: "keeper:eth", level: "page", text: `The keeper has ${fmt(p.ethWei, 18)} ETH on the stock chain, under the 0.003 ETH floor.` });
  if (p.strkRaw === null) out.push({ key: "keeper:strk:unread", level: "warn", text: "The Starknet relayer's STRK couldn't be read." });
  else if (p.strkRaw < MIN_RELAYER_STRK_RAW) out.push({ key: "keeper:strk", level: "page", text: `The Starknet relayer has ${fmt(p.strkRaw, 18)} STRK, under the 20 STRK floor.` });
  return out;
}
/** Which keeper alarms stop new orders (the others only tell the owner). Owner 2026-12-14 ("work without getting
 *  back to us"): the Starknet relayer is a BACKUP. Hyperlane's own permissionless relayers deliver into Starknet (the
 *  first live buy was delivered by them), and a lane that stops delivering is caught by the lane checks and opens the
 *  rescue. So the relayer's STRK floor pages, but never stops trading. */
export const KEEPER_HOLDS = new Set(["keeper:none", "keeper:stale", "keeper:eth"]);

/** Orders: unfinished and more than 10 minutes past the deadline. */
export function stuckCheck(orders: readonly WatchOrder[], nowS: number): Alarm[] {
  const stuck = orders.filter((o) => !o.final && o.deadlineS > 0 && nowS > o.deadlineS + STUCK_AFTER_S);
  if (!stuck.length) return [];
  const worst = stuck.reduce((a, b) => (a.deadlineS <= b.deadlineS ? a : b));
  return [{ key: `stuck:${worst.hash}`, level: "page", text: `${stuck.length} order(s) are unfinished more than 10 minutes past the deadline (${stuck.filter((o) => o.atBox).length} with value still at the box). Oldest: ${worst.side} ${worst.hash}, state ${worst.state}, ${Math.round((nowS - worst.deadlineS) / 60)} min late.` }];
}

/** Audit round 2 M-3d: a request is matched by its Hyperlane message id when both sides have one (it covers every
 *  byte of the request: box, receiver, amount, expiry); the field key is the fallback for reads without it. */
export const rescueKey = (r: { snUser?: string; sender?: string; action: number; payTo: string; lsId: string; seq: string; id?: string }) => {
  if (r.id) { try { return `id:${BigInt(r.id).toString(16)}`; } catch { /* fall through */ } }
  const who = (() => { try { return BigInt(r.snUser ?? r.sender ?? "0x0").toString(16); } catch { return "?"; } })();
  const ls = (() => { try { return BigInt(r.lsId).toString(16); } catch { return "?"; } })();
  return `${who}:${r.action}:${lc(r.payTo)}:${ls}:${r.seq}`;
};
/** Rescues (EVM audit L-1): a request on Robinhood Chain that Starknet never dispatched from that user is a forgery
 *  through the Starknet validator set, and the guardian has until `notBefore` to veto it. `snCaughtUp`: the Starknet
 *  scan has passed the time the request was seen (so "not found" means not there). Alarm only, never a pause: anyone
 *  can request a rescue of their own order. */
export function rescueCheck(pending: WatchState["rescues"], sn: WatchState["snRescues"], snCaughtUp: boolean): { matched: string[]; alarms: Alarm[]; flagged: string[] } {
  const matched: string[] = [], alarms: Alarm[] = [], flagged: string[] = [];
  for (const [k, r] of Object.entries(pending)) {
    if (sn[k] !== undefined) { matched.push(k); continue; }
    if (!snCaughtUp || r.alarmed) continue;
    flagged.push(k);
    alarms.push({ key: `rescue:${k}`, level: "page", text: `GUARDIAN: a rescue request on box ${r.ev.box} (action ${r.ev.action}, pays ${r.ev.payTo}, number ${r.ev.seq}, transaction ${r.ev.tx}) has no matching request from that Starknet account. Check it and veto if it is not the user's.` });
  }
  return { matched, alarms, flagged };
}

/** Config (EVM audit L-2): what changed against the baseline. `pause` = a change only the owner key can make and that
 *  widens who controls money (owner, pending owner, guardian, pauser, a new keeper, a new or re-enabled venue);
 *  `alarm` = a change that only narrows (a keeper removed, a venue disabled, a pending owner cleared). */
export function configDrift(base: ConfigSnapshot, cur: ConfigSnapshot): { pause: string[]; hold: string[]; alarm: string[] } {
  const pause: string[] = [], hold: string[] = [], alarm: string[] = [];
  const zero = (a: string) => { try { return BigInt(a) === 0n; } catch { return false; } };
  const field = (name: string, a: string, b: string) => {
    if (lc(a) === lc(b)) return;
    (name.endsWith("pending owner") && zero(b) ? alarm : pause).push(`${name} changed from ${a} to ${b}`);
  };
  field("route owner", base.routeOwner, cur.routeOwner);
  field("route pending owner", base.routePendingOwner, cur.routePendingOwner);
  field("route guardian", base.routeGuardian, cur.routeGuardian);
  field("guard owner", base.guardOwner, cur.guardOwner);
  field("guard pending owner", base.guardPendingOwner, cur.guardPendingOwner);
  field("guard guardian", base.guardGuardian, cur.guardGuardian);
  field("guard pauser", base.guardPauser, cur.guardPauser);
  const bk = new Set(base.keepers.map(lc)), ck = new Set(cur.keepers.map(lc));
  for (const k of ck) if (!bk.has(k)) pause.push(`a keeper was added: ${k}`);
  for (const k of bk) if (!ck.has(k)) alarm.push(`a keeper was removed: ${k}`);
  // a route is add-only and owner-only. A new one gets its own collateral router and bucket and can release nothing
  // of an existing route's collateral, so it alarms and does not pause (the owner adds 15 after the smoke test)
  if (base.routeCount !== undefined && cur.routeCount !== undefined && cur.routeCount !== base.routeCount) {
    alarm.push(`the route count changed from ${base.routeCount} to ${cur.routeCount} (check every new route against the deploy sheet, then record a new baseline)`);
  }
  const slot = (v: string) => { const [id, router, target, kind, enabled] = lc(v).split(":"); return { id, body: `${router}:${target}:${kind}`, enabled: enabled === "true" }; };
  const bv = new Map(base.venues.map((v) => [slot(v).id, slot(v)]));
  for (const v of cur.venues) {
    const c = slot(v), b = bv.get(c.id);
    if (!b) { (c.enabled ? pause : alarm).push(`venue ${c.id} was added (${c.body})`); continue; }
    if (b.body !== c.body) pause.push(`venue ${c.id} changed to ${c.body}`);
    else if (!b.enabled && c.enabled) pause.push(`venue ${c.id} was enabled`);
    else if (b.enabled && !c.enabled) alarm.push(`venue ${c.id} was disabled`);
  }
  // audit round 2 M-3e: limits, fee, lanes, buckets, reserve share, a queued loosen. Audit round 3 R3-4: these are
  // owner tunables that can't give a key control of money, so they hold NEW orders (sticky, until ACK_DRIFT_CMD) and
  // page, but do not switch the keeper off: orders already made carry their own signed limits. A fee change only
  // alarms (every order is filled at most at the fee it signed: round 2 M-9).
  if (base.params && cur.params) {
    for (const k of new Set([...Object.keys(base.params), ...Object.keys(cur.params)])) {
      const a = base.params[k] ?? "-", b = cur.params[k] ?? "-";
      if (lc(a) !== lc(b)) (k === "feeBps" ? alarm : hold).push(`${k} changed from ${a} to ${b}`);
    }
  }
  return { pause, hold, alarm };
}

// ───────────────────────────── one pass ─────────────────────────────

export interface WatchResult { state: WatchState; alarms: Alarm[]; paused: boolean; pauseTx: Hex | null; hold: string | null; unread: string[] }

/** One round of every check. Never throws: a read that fails is recorded as unread (a failed check, not a pass). */
/** 2026-12-18 live: 48 passes over 150 s and one of 277 s, each stretched by ONE slow read (the stock chain head, a
 *  ticker's releases), so the heartbeat went silent past the 180 s page line though the process was fine. Every READ
 *  in a pass now gets its own timeout, and once the pass budget is spent the remaining reads answer "unread" at once.
 *  A timed-out read is a failed read: it is recorded as unread, exactly like an RPC error (never a pass, never a
 *  violation), so READ_FAILS_HOLD still stops new orders after three such rounds. Writes and actions (pause, veto, kill,
 *  the hold row, alarms, receipts) and paused() are never cut short. Worst case a pass ends within budget + 1 timeout. */
export const WATCH_READ_TIMEOUT_MS = 20_000;
// 2026-12-19 live: a 40 s budget was spent under load (Mac load ~8), 14-18 reads came back unread three rounds running and
// new orders were held though nothing was wrong. 120 s + one 20 s timeout = 140 s still lands the beat inside the 180 s
// page line (WATCH_SILENT_MS); slow-but-answering reads now finish, a truly hung one still times out as unread.
export const WATCH_PASS_BUDGET_MS = 120_000;
const WATCH_READS = ["rhHead", "snHead", "supply", "backing", "supplyAt", "backingAt", "snBlockTime", "releases", "dispatchedAfter", "lane", "beat", "gas", "orders", "rescueRequests", "snDispatched", "snRescues", "config", "reserveOpen", "priceReady"] as const;
export function boundedWatchIo(io: WatchIo, startMs: number, clock: () => number = Date.now, timeoutMs = WATCH_READ_TIMEOUT_MS, budgetMs = WATCH_PASS_BUDGET_MS): WatchIo {
  const out: WatchIo = { ...io };
  for (const k of WATCH_READS) {
    const f = io[k] as ((...a: unknown[]) => Promise<unknown>) | undefined;
    if (typeof f !== "function") continue;
    (out as unknown as Record<string, unknown>)[k] = (...args: unknown[]) => {
      if (clock() - startMs > budgetMs) return Promise.reject(new Error(`${k}: the pass budget is spent`));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`${k}: no answer in ${timeoutMs} ms`)), timeoutMs); });
      return Promise.race([f.apply(io, args), late]).finally(() => clearTimeout(timer));
    };
  }
  return out;
}

export async function watchPass(io: WatchIo, tickers: readonly WatchTicker[], prev: WatchState): Promise<WatchResult> {
  const now = io.now(), nowS = Math.floor(now / 1000);
  const st: WatchState = { ...prev, short: { ...prev.short }, rescues: { ...prev.rescues }, snRescues: { ...prev.snRescues }, alarmed: { ...prev.alarmed } };
  const alarms: Alarm[] = [], unread: string[] = [], pauseWhy: string[] = [], holdWhy: string[] = [], driftWhy: string[] = [], holdDriftWhy: string[] = [];
  const tryRead = async <T,>(name: string, f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { unread.push(name); return null; } };

  // heads: a stale node makes every chain read below "unread", never a violation. Starknet first, then Robinhood
  // (audit round 2 M-3a: the backing read must be at or after the supply read's time)
  const sn = await tryRead("Starknet head", () => io.snHead());
  const rh = await tryRead("stock chain head", () => io.rhHead());
  const rhFresh = !!rh && nowS - rh.timeS <= HEAD_MAX_AGE_S.rh, snFresh = !!sn && nowS - sn.timeS <= HEAD_MAX_AGE_S.sn;
  if (rh && !rhFresh) unread.push("stock chain head (stale)");
  if (sn && !snFresh) unread.push("Starknet head (stale)");

  // 1. backing, per ticker, at PINNED blocks (audit round 2 M-3a): supply at Starknet block S, backing at Robinhood
  //    block R whose time is at or after S's. A buy locks before it mints and a sale burns before it releases, so that
  //    order can only under-state a shortfall, except a sale burned after S and released by R: only those releases
  //    (matched to a Starknet dispatch after S by message id, M-3c) are allowed for. A lagging Robinhood node (R older
  //    than S) leaves the round unread, never a violation.
  const gaps: Record<string, bigint> = {};
  let pin: { s: number; r: bigint } | null = null;
  if (rh && sn && rhFresh && snFresh) {
    let s = sn.block, sTime = sn.timeS;
    if (sTime > rh.timeS && io.snBlockTime) {
      // the Starknet head is newer than the Robinhood one: step back to a Starknet block at or before R's time
      s = Math.max(0, sn.block - Math.ceil((sTime - rh.timeS) / 2) - 1);
      sTime = (await tryRead("Starknet block time", () => io.snBlockTime!(s))) ?? Number.MAX_SAFE_INTEGER;
    }
    if (sTime <= rh.timeS) pin = { s, r: rh.block };
    else unread.push("stock chain behind Starknet");
  }
  if (rh && pin) {
    for (const t of tickers) {
      const supply = await tryRead(`${t.ticker} supply`, () => (io.supplyAt ? io.supplyAt(t.sToken, pin!.s) : io.supply(t.sToken)));
      const backing = supply === null ? null : await tryRead(`${t.ticker} backing`, () => (io.backingAt ? io.backingAt(t.token, pin!.r) : io.backing(t.token)));
      const rel = backing === null ? null : await tryRead(`${t.ticker} releases`, () => io.releases(t.router, RELEASE_LOOKBACK_S, pin!.r));
      const ids = rel ? rel.map((x) => x.id).filter((x): x is string => !!x) : [];
      const after = rel === null ? null : ids.length ? await tryRead(`${t.ticker} in-flight burns`, () => io.dispatchedAfter(ids, pin!.s)) : new Set<string>();
      if (supply === null || backing === null || rel === null || after === null) continue; // unread: the streak neither grows nor resets
      const released = rel.reduce((a, x) => a + (x.id && after.has(x.id) ? x.amount : 0n), 0n);
      const b = backingCheck({ supply, backing, released, decimals: t.decimals });
      if (b.short === 0n) { delete st.short[t.ticker]; continue; }
      gaps[t.ticker] = b.gap;
      const n = (st.short[t.ticker] ?? 0) + 1;
      st.short[t.ticker] = n;
      const text = `BACKING: S-${t.ticker} supply on Starknet is ${fmt(supply, t.decimals)} but only ${fmt(backing, t.decimals)} ${t.ticker} is locked on the stock chain (short by ${fmt(b.gap, t.decimals)}; pass ${n} of ${SHORT_PASSES}).`;
      alarms.push({ key: `backing:${t.ticker}`, level: "page", text });
      if (n >= SHORT_PASSES) pauseWhy.push(text);
    }
  }

  // 2. validators: alarm (new orders are already refused at the API while a lane is held)
  for (const lane of ["rhsn", "snrh"] as LaneId[]) {
    const v = await tryRead(`${lane} validators`, () => io.lane(lane));
    if (v && !v.ok) alarms.push({ key: `lane:${lane}:${v.reason ?? "stale"}`, level: v.reason === "read" ? "warn" : "page", text: `VALIDATORS: ${laneText(v)}` });
  }

  // 3. keeper heartbeat and gas
  const beat = await io.beat().catch(() => ({ v: null, read: false }));
  const gas = beat.v ? await io.gas(beat.v).catch(() => ({ ethWei: null, strkRaw: null })) : { ethWei: null, strkRaw: null };
  for (const a of keeperCheck({ beat: beat.v, read: beat.read, now, ...gas })) {
    alarms.push(a);
    if (KEEPER_HOLDS.has(a.key)) holdWhy.push(a.text);
  }

  // ROUND2_WEB_FOLLOWUPS item 2: the reserve opened by itself while a keeper is supposed to be running
  if (io.reserveOpen && beat.v && (await io.reserveOpen().catch(() => false))) alarms.push({ key: "reserve:open", level: "info", text: "The guard's sale reserve is open to every release (no keeper announcement for 7 days) while the keeper is supposed to be running: check its heartbeat announcement." });

  // 4. stuck orders
  const orders = await tryRead("orders", () => io.orders());
  if (orders) alarms.push(...stuckCheck(orders, nowS));

  // 5. rescue requests (alarm; with the pause key, a veto 30 minutes before an unmatched one may run)
  if (rh && sn) {
    const rhFrom = st.rhBlock === null ? rh.block : BigInt(st.rhBlock) + 1n;
    // audit round 3 R3-4: a first run (or a reset state) scans back SN_RESCUE_KEEP_S, and the scan goes in chunks with
    // a saved cursor, so a long stop or a busy mailbox never leaves it unread for ever
    let snFrom = st.snBlock === null ? null : st.snBlock + 1;
    if (snFrom === null) {
      const t = io.snBlockTime && sn.block > 1_000 ? await io.snBlockTime(sn.block - 1_000).catch(() => null) : null;
      const perBlock = t !== null && sn.timeS > t ? Math.max(0.1, (sn.timeS - t) / 1_000) : SN_BLOCK_S_FALLBACK;
      snFrom = Math.max(0, sn.block - Math.ceil(SN_RESCUE_KEEP_S / perBlock));
    }
    const chunk = Math.max(SN_SCAN_MIN_BLOCKS, Math.min(SN_SCAN_BLOCKS, st.snChunk ?? SN_SCAN_BLOCKS));
    const snTo = Math.min(sn.block, snFrom + chunk - 1);
    const from = snFrom;
    const snNew = from <= sn.block ? await tryRead("Starknet rescue requests", () => io.snRescues(from, snTo)) : [];
    if (snNew) { for (const r of snNew) st.snRescues[rescueKey(r)] = now; if (from <= sn.block) st.snBlock = snTo; st.snChunk = Math.min(SN_SCAN_BLOCKS, chunk * 2); }
    else st.snChunk = Math.max(SN_SCAN_MIN_BLOCKS, Math.floor(chunk / 2));
    const snCaught = !!snNew && (from > sn.block || snTo === sn.block);
    const evs = rhFrom <= rh.block ? await tryRead("rescue requests", () => io.rescueRequests(rhFrom, rh.block)) : [];
    if (evs) {
      for (const e of evs) { const k = rescueKey(e); if (!st.rescues[k]) st.rescues[k] = { ev: { ...e, block: e.block.toString() }, at: now, alarmed: false }; }
      st.rhBlock = rh.block.toString();
    }
    // "not found on Starknet" counts only once the Starknet scan covers this pass and its head is fresh
    const r = rescueCheck(st.rescues, st.snRescues, snCaught && snFresh);
    for (const k of r.matched) delete st.rescues[k];
    // audit round 3 R3-4: an unmatched request is looked up on Starknet BY ITS ID before anyone is paged to veto it
    const byId = async (ev: (typeof st.rescues)[string]["ev"]): Promise<SnDispatched> => (io.snDispatched ? io.snDispatched(ev).catch(() => null) : false);
    for (const k of r.flagged) {
      const ev = st.rescues[k].ev, d = await byId(ev);
      if (d === true) { delete st.rescues[k]; continue; }
      st.rescues[k] = { ...st.rescues[k], alarmed: true, checked: d === false ? "never" : "unknown" };
      const a = r.alarms.find((x) => x.key === `rescue:${k}`);
      if (a) alarms.push(d === false ? a : { ...a, text: `${a.text} Starknet could not be read for its message id: it will NOT be vetoed automatically. Check it by hand.` });
    }
    // audit round 2 M-3d: still unmatched (the Starknet scan caught up) at notBefore - VETO_BEFORE_S: veto it. Audit
    // round 3 R3-4: only on a definite "never dispatched", read by id right before the veto; unknown = page, no veto
    if (snCaught && snFresh && io.veto) {
      st.vetoed = { ...(st.vetoed ?? {}) };
      for (const [k, v] of Object.entries(st.rescues)) {
        const nb = v.ev.notBefore;
        if (!v.alarmed || st.vetoed[k] || nb === undefined || nowS < nb - VETO_BEFORE_S || nowS >= nb) continue;
        const d = await byId(v.ev);
        if (d === true) { delete st.rescues[k]; alarms.push({ key: `rescue:found:${k}`, level: "info", text: `The rescue on box ${v.ev.box} was found on Starknet by its message id: not vetoed.` }); continue; }
        if (d === null) { alarms.push({ key: `veto:unknown:${k}`, level: "page", text: `GUARDIAN: the rescue on box ${v.ev.box} has no Starknet match in the scan and Starknet can't be read for its message id: NOT vetoed automatically. Check it and VETO BY HAND if it is not the user's (it may run at ${new Date(nb * 1000).toISOString()}).` }); continue; }
        try {
          const tx = await io.veto(v.ev.box as Address);
          if (!tx) { alarms.push({ key: `veto:nokey:${k}`, level: "page", text: `GUARDIAN: VETO BY HAND the rescue on box ${v.ev.box} (no pause key here); it may run at ${new Date(nb * 1000).toISOString()}.` }); continue; }
          const rc = io.txReceipt ? await io.txReceipt(tx).catch(() => null) : "success";
          if (rc === "success") { st.vetoed[k] = tx; alarms.push({ key: `vetoed:${k}`, level: "page", text: `VETOED the unmatched rescue on box ${v.ev.box} (transaction ${tx}).` }); }
          else alarms.push({ key: `veto:failed:${k}`, level: "page", text: `The veto of the rescue on box ${v.ev.box} did not land (transaction ${tx}): VETO BY HAND.` });
        } catch (e) {
          alarms.push({ key: `veto:failed:${k}`, level: "page", text: `The veto of the rescue on box ${v.ev.box} failed (${String((e as Error)?.message ?? e).slice(0, 120)}): VETO BY HAND.` });
        }
      }
    }
    for (const [k, at] of Object.entries(st.snRescues)) if (now - at > SN_RESCUE_KEEP_S * 1000) delete st.snRescues[k];
    for (const [k, v] of Object.entries(st.rescues)) if (now - v.at > 7 * 86_400_000) delete st.rescues[k];
  }

  // 6. config drift against the baseline (the first good read records it)
  const cfg = await tryRead("route and guard config", () => io.config());
  if (cfg) {
    if (!st.baseline) {
      // audit round 3 R3-4: the first good read is the baseline, so a config that was wrong at the first run would be
      // "normal" for ever: it is printed in full and new orders wait until a person confirms it
      st.baseline = cfg; st.baselineAcked = false;
      alarms.push({ key: "config:baseline", level: "page", text: `Config baseline recorded: route owner ${cfg.routeOwner}, guardian ${cfg.routeGuardian}, keepers ${cfg.keepers.join(", ") || "none"}, ${cfg.routeCount ?? "-"} route(s), venues ${cfg.venues.join(" ") || "none"}, guard owner ${cfg.guardOwner}, pauser ${cfg.guardPauser}${cfg.params ? `, params ${Object.entries(cfg.params).map(([k, v]) => `${k}=${v}`).join("; ")}` : ""}. A person must check it against the deploy sheet and confirm: ${ACK_BASELINE_CMD}. New orders are held until then.` });
    } else {
      if (st.baseline.routeCount === undefined && cfg.routeCount !== undefined) st.baseline = { ...st.baseline, routeCount: cfg.routeCount };
      if (st.baseline.params === undefined && cfg.params !== undefined) st.baseline = { ...st.baseline, params: cfg.params };
      const d = configDrift(st.baseline, cfg);
      for (const c of d.alarm) alarms.push({ key: `config:${c}`, level: "warn", text: `CONFIG: ${c}. If it was the owner's own change: ${ACK_DRIFT_CMD}.` });
      // audit round 2 M-3b: a widening change holds new orders (sticky), switches the keeper off and pages; it never
      // pauses (a pause can't stop a rogue keeper or venue, and it blocks every user's rescue request)
      for (const c of d.pause) { const text = `CONFIG: ${c}. This was not in the recorded baseline. The keeper was switched off and new orders are held. If it was the owner's own change, check it, then: ${ACK_DRIFT_CMD} and ${KEEPER_RESUME_CMD}.`; alarms.push({ key: `config:${c}`, level: "page", text }); driftWhy.push(text); }
      // audit round 3 R3-4: an owner tunable changed: new orders held (sticky), the keeper keeps serving open orders
      for (const c of d.hold) { const text = `CONFIG: ${c}. New orders are held (open orders keep moving). If it was the owner's own change: ${ACK_DRIFT_CMD}.`; alarms.push({ key: `config:${c}`, level: "page", text }); holdDriftWhy.push(text); }
    }
  }

  // 6b. quotes (2026-12-19 live: a Saturday of "Checking the market price: retrying." on every quote, 0 alarms): a stock
  //     with no reference price for NO_PRICE_PASSES passes pages. Alarm only: it never holds orders (the gate already
  //     refuses them), and a failed probe counts as nothing (it is not one of the reads that hold).
  if (io.priceReady) {
    const np: Record<string, number> = { ...(st.noPrice ?? {}) };
    const bad: string[] = [];
    for (const t of tickers) {
      const ok = await io.priceReady(t.ticker, t.token).catch(() => undefined);
      if (ok === undefined) continue;
      if (ok === false) { np[t.ticker] = (np[t.ticker] ?? 0) + 1; if (np[t.ticker] >= NO_PRICE_PASSES) bad.push(t.ticker); }
      else delete np[t.ticker];
    }
    st.noPrice = np;
    if (bad.length) alarms.push({ key: "quotes:noprice", level: "page", text: `Stock quotes are being refused: no market price for ${bad.slice(0, 8).join(", ")}${bad.length > 8 ? ` and ${bad.length - 8} more` : ""} for ${NO_PRICE_PASSES}+ passes.` });
  }

  // 7. itself: three unread rounds in a row stop new orders
  st.readFails = unread.length ? st.readFails + 1 : 0;
  if (st.readFails >= READ_FAILS_HOLD) {
    const text = `The watchdog couldn't complete its reads ${st.readFails} rounds in a row (${unread.slice(0, 4).join(", ")}).`;
    alarms.push({ key: "watch:unread", level: "page", text });
    holdWhy.push(text);
  }

  // audit round 3 R3-4: an unconfirmed baseline holds new orders (clears itself once a person confirms it)
  if (st.baselineAcked === false) holdWhy.push(`The watchdog's config baseline is not confirmed yet: ${ACK_BASELINE_CMD}.`);
  if (holdDriftWhy.length && !st.hold?.sticky) st.hold = { reason: holdDriftWhy[0], sticky: true };
  // config drift: sticky hold, the keeper switched off, page (never a pause)
  if (driftWhy.length) {
    if (!st.hold?.sticky) st.hold = { reason: driftWhy[0], sticky: true };
    if (io.kill) await io.kill(driftWhy[0].slice(0, 200)).catch(() => alarms.push({ key: "kill:failed", level: "page", text: "The keeper's kill row couldn't be written: STOP THE KEEPER BY HAND." }));
  }
  // act: pause (sticky hold with it), or a hold that clears by itself when its causes do
  let pauseTx: Hex | null = null, paused = false;
  if (pauseWhy.length) {
    st.hold = { reason: pauseWhy[0], sticky: true };
    const already = await io.paused().catch(() => false);
    // audit round 2 M-3b: our pause was lifted before it ran out = a person acknowledged those gaps. Pause again only
    // for a new or larger gap (or once our pause would have run out anyway)
    const acked = !already && st.pausedAt !== null && st.pausedUntil != null && nowS < st.pausedUntil;
    const fresh = Object.entries(gaps).filter(([k, g]) => { const was = st.pausedGaps?.[k]; return was === undefined || g > BigInt(was); });
    if (already) paused = true;
    else if (acked && !fresh.length) alarms.push({ key: "pause:acked", level: "warn", text: "The watchdog's pause was lifted by hand: the same gap is not paused again (a new or larger gap would be)." });
    else if (st.pausedAt === null || now - st.pausedAt > 120_000 || acked) {
      try {
        const until = nowS + PAUSE_FOR_S;
        pauseTx = await io.pause(BigInt(until));
        const rc = pauseTx && io.txReceipt ? await io.txReceipt(pauseTx).catch(() => null) : "success";
        if (pauseTx && rc === "success") {
          paused = true; st.pausedAt = now; st.pausedUntil = until;
          st.pausedGaps = Object.fromEntries(Object.entries(gaps).map(([k, g]) => [k, g.toString()]));
          alarms.push({ key: `paused:${pauseTx}`, level: "page", text: `PAUSED the route's releases (transaction ${pauseTx}). The guardian or the owner lifts it after checking.` });
        } else if (pauseTx) alarms.push({ key: "pause:failed", level: "page", text: `The pause transaction ${pauseTx} did not land (${rc ?? "no receipt"}): PAUSE BY HAND.` });
        else alarms.push({ key: "pause:nokey", level: "page", text: "A pause is needed but this watchdog has no pause key: PAUSE BY HAND (guardian or owner)." });
      } catch (e) {
        alarms.push({ key: "pause:failed", level: "page", text: `The pause transaction failed (${String((e as Error)?.message ?? e).slice(0, 120)}): PAUSE BY HAND.` });
      }
    }
  } else if (!st.hold?.sticky) {
    st.hold = holdWhy.length ? { reason: holdWhy[0], sticky: false } : null;
  }
  const hold = st.hold?.reason ?? null;
  await io.setHold(hold).catch(() => { unread.push("hold row"); });

  // notify, once per alarm per half hour
  const send: Alarm[] = [];
  for (const a of alarms) {
    const last = st.alarmed[a.key];
    if (last !== undefined && now - last < REALARM_MS) continue;
    st.alarmed[a.key] = now;
    send.push(a);
  }
  for (const [k, at] of Object.entries(st.alarmed)) if (now - at > 86_400_000) delete st.alarmed[k];
  for (const a of send) await io.notify(a).catch(() => {});
  await import("./stockFastWatch").then((m) => m.fastWatchHook((a) => io.notify(a))).catch(() => {});
  return { state: st, alarms, paused, pauseTx, hold, unread };
}
