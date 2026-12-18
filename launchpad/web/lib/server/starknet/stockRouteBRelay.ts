import "server-only";
// STARKPad stock route B self-relays (design §2, §9, §11.1). Validators sign every Hyperlane message whatever lane it is
// on, and `Mailbox.process` is permissionless, so we deliver our own route's messages the moment they are signed:
//   Robinhood -> Starknet (a buy's S- mint, a refund / return / surplus as S-): all 4 Robinhood validator buckets polled
//     IN PARALLEL every 400 ms; at 3 signatures (SnRhIsm's threshold) the S- token's message is processed on Starknet.
//   Starknet -> Robinhood (a sale's release): the 3 Starknet validator buckets polled the same way; the metadata is
//     built for Robinhood's default ISM by walking the ISM tree off the chain (SStockGuardIsm -> routing -> aggregation
//     -> message-id 2/3), exactly as Hyperlane's relayer does; the release waits while the route's limit has no room.
//     Audit 2026-12-11 M-1: before it delivers a sale's release the keeper announces it (RhStockRoute.expectRelease,
//     keeper-only, for an order that can still sell), so the release draws on the router's sale reserve and not only
//     on the public part anyone can empty. An order that can no longer sell is never announced: public room only.
// Only messages of OUR routes are relayed (a configured collateral router <-> its own S- token): we never pay gas for
// someone else's message. Each relay runs once per transaction in the background; callers read its state (RelayView),
// so a keeper pass never blocks on signatures. Whoever delivers first wins; the mailbox makes the other a no-op.
// Env: STOCK_ROUTE_B_KEEPER_KEY (Robinhood process), MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET +
// MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET (Starknet process, STRK), STOCK_ROUTE_B_RH_RPC.
import { Account, RpcProvider } from "starknet";
import { createPublicClient, createWalletClient, encodeFunctionData, fallback, http, keccak256, parseEventLogs, type Abi, type Address, type Hex, type Log } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { STARKNET_WARP } from "../../multichain/starknet";
import { decodeMessage, encodeMessage, messageId, processCalldata, type HypMessage, type SignedCheckpoint } from "../../multichain/starknetRelay";
import { snCall, snNodeRefused, snRpc, starknetNodes } from "./rpc";
import { u256 } from "../../starknet/encode";
import {
  RH_CHAIN_ID, RH_MAILBOX, RH_MERKLE_HOOK, RH_THRESHOLD, RH_VALIDATORS, SN_DOMAIN, SN_VALIDATORS, checkpointUrl, ismMetadata, messageIdMetadata,
  releaseKey, snBurnOf, type IsmNode, type RouteBConfig, type SellOrder, type SnEvent,
} from "../../starknet/stockRouteB";
import { dropLease, takeLease, waitLease } from "./stockRouteBLease";
import { sendRefused } from "./stockRouteBGuard";
import { guardIsmAbi, ismWalkAbi, keeperRelayAbi, mailboxAbi, routeAbi, ISM_AGGREGATION, ISM_MESSAGE_ID_MULTISIG, ISM_NULL, ISM_ROUTING } from "../../starknet/stockRouteBAbi";

export const RELAY_POLL_MS = 400;
/** One background run keeps trying this long; a finished run that didn't deliver is restarted by the next keeper pass. */
const RELAY_RUN_MS = 10 * 60_000;
const RESTART_AFTER_MS = 30_000;
const ROOM_RETRY_MS = 5_000;
/** Speed audit 2026-12-14: a read that failed, or a sell plan not ready yet, is asked again after 1 s (was 5 s: up to
 *  4 s lost per transient). A real hold (the release limit, a pending rescue, a send that failed) keeps ROOM_RETRY_MS. */
export const READ_RETRY_MS = 1_000;

export interface RelayView { /** the release went with its sale (sellOrRevert) */ sold?: boolean; delivered: boolean; snTx?: string; rhTx?: Hex; messageIds: Hex[]; held?: boolean; error?: string; signedMs?: number; /** the transaction sent nothing to Starknet */ nothing?: boolean }

/** What the relays read and send (tests: a fake chain and fake buckets). */
export interface RelayDeps {
  /** Where each validator publishes its checkpoints (live: RH_VALIDATORS / SN_VALIDATORS). */
  buckets: { rh: readonly { address: string; bucket: string }[]; sn: readonly { address: string; bucket: string }[] };
  now(): number;
  sleep(ms: number): Promise<void>;
  fetchCheckpoint(url: string): Promise<SignedCheckpoint | null>;
  rhReceiptLogs(tx: Hex): Promise<Log[]>;
  snDelivered(id: Hex): Promise<boolean>;
  snProcess(meta: Hex, m: HypMessage): Promise<{ tx: string; ok: boolean }>;
  /** Optional: the keeper log's full line for a failed delivery (reason, relayer address, deployed, STRK). */
  logFail?(id: Hex, e: unknown): void;
  snEvents(tx: string): Promise<SnEvent[] | null>;
  rhDelivered(id: Hex): Promise<boolean>;
  rhIsmTree(ism: Address, message: Hex): Promise<IsmNode>;
  /** The router's release room right now: the public part, the sale reserve, and the guard's pause. */
  rhRoom(ism: Address, router: Address): Promise<{ available: bigint; availableSale: bigint; paused: boolean; capacity?: bigint }>;
  /** SStockGuardIsm.expectedAt for this release (unix s it was announced; 0 = not announced; it does not expire).
   *  Audit round 3 R3-1: an announcement at or before the guard's expectFloor (voidExpected) answers 0: void. */
  rhExpected(ism: Address, router: Address, box: Address, amount: bigint): Promise<bigint>;
  /** Audit round 3 R3-2: RhStockRoute.rescuePending(box). Absent (tests of older paths) = never pending. */
  rhRescuePending?(route: Address, box: Address): Promise<boolean>;
  /** Audit round 3 R3-2: RhKeeperRelay.sellOrRevert from the keeper key (its operator): announce, deliver, sell in one
   *  transaction, or nothing. ok = mined and not reverted. */
  rhSellOrRevert?(relay: Address, meta: Hex, message: Hex, order: SellOrder, venueId: number, route: Hex, value: bigint): Promise<{ tx: Hex; ok: boolean }>;
  /** RhStockRoute.expectRelease(order) from the keeper key; ok = mined and not reverted. */
  rhExpect(route: Address, order: SellOrder): Promise<{ tx: Hex; ok: boolean }>;
  rhProcess(meta: Hex, message: Hex): Promise<{ tx: Hex; ok: boolean }>;
  /** Audit M5: only one process delivers a message at a time (a lease in the shared store, by message id). false =
   *  another process holds it. Absent (tests) = this process alone. */
  claim?(id: Hex): Promise<boolean>;
  /** Speed S7: called once when a Robinhood -> Starknet relay starts (live: warms the Starknet tip estimate). */
  warm?(): void;
}

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160);
const same = (a: string, b: string) => BigInt(a) === BigInt(b);

/** Ours: a configured collateral router sending to its own S- token (or the reverse for Starknet -> Robinhood). */
export function ourRoute(c: RouteBConfig, router: string, sToken: string): boolean {
  const routes = [...Object.values(c.stocks).map((s) => ({ router: s.router, sToken: s.sToken })), c.usdg];
  return routes.some((r) => same(r.router, router) && same(r.sToken, sToken));
}

interface Run { view: RelayView; started: number; done: boolean }
const runs = new Map<string, Run>();
function start(key: string, deps: RelayDeps, go: (r: Run) => Promise<void>): RelayView {
  const cur = runs.get(key);
  if (cur && (!cur.done || cur.view.delivered || deps.now() - cur.started < RESTART_AFTER_MS)) return cur.view;
  if (runs.size > 2_000) for (const [k, r] of runs) if (r.done && deps.now() - r.started > 3_600_000) runs.delete(k);
  const r: Run = { view: { delivered: false, messageIds: [], ...(cur?.view.held ? { held: true } : {}) }, started: deps.now(), done: false };
  runs.set(key, r);
  void go(r).catch((e) => { r.view.error = short(e); }).finally(() => {
    r.done = true;
    for (const f of settledListeners) { try { f(key, r.view); } catch { /* a listener never stops a relay */ } }
  });
  return r.view;
}
/** Speed S2: told when a relay run ends (delivered, sold, or given up), with its key (`rs:<rhTx>` or
 *  `sr:<snTx hex>:<box>`): the keeper wakes the order at once instead of finding out on its next scheduled pass. */
type RelaySettled = (key: string, view: RelayView) => void;
const settledListeners = new Set<RelaySettled>();
export function onRelaySettled(f: RelaySettled): () => void { settledListeners.add(f); return () => { settledListeners.delete(f); }; }
/** Speed S4: the wait between bucket polls, less the time the poll itself took (the period was 400 ms PLUS the reads). */
export const pollGap = (startedAt: number, now: number, every = RELAY_POLL_MS) => Math.max(0, every - (now - startedAt));
/** Test hook: forget every run. */
export const resetRelays = () => { runs.clear(); announces.clear(); };

// ───────────────────────────── Robinhood -> Starknet ─────────────────────────────

/** Start (once) or read the delivery of `rhTx`'s route-B messages into Starknet. */
export function relayRhToSn(c: RouteBConfig, rhTx: Hex, deps: RelayDeps = liveDeps()): RelayView {
  return start(`rs:${rhTx.toLowerCase()}`, deps, (r) => runRhToSn(c, rhTx, deps, r));
}

async function runRhToSn(c: RouteBConfig, rhTx: Hex, deps: RelayDeps, run: Run) {
  const v = run.view;
  const ev = parseEventLogs({ abi: mailboxAbi, logs: await deps.rhReceiptLogs(rhTx) });
  const found: { msg: HypMessage; index: number; id: Hex }[] = [];
  for (const d of ev) {
    if (d.eventName !== "Dispatch" || !same(d.address, RH_MAILBOX) || Number(d.args.destination) !== SN_DOMAIN) continue;
    const msg = decodeMessage(d.args.message), id = messageId(msg);
    const ins = ev.find((l) => l.eventName === "InsertedIntoTree" && same(l.address, RH_MERKLE_HOOK) && l.args.messageId.toLowerCase() === id.toLowerCase());
    if (ins && ins.eventName === "InsertedIntoTree") found.push({ msg, index: Number(ins.args.index), id });
  }
  const ours = found.filter((f) => f.msg.origin === RH_CHAIN_ID && ourRoute(c, `0x${f.msg.sender.slice(-40)}`, f.msg.recipient));
  if (!ours.length) { v.error = found.length ? "Not a STARKPad stock route message." : "That transaction sent nothing to Starknet."; v.nothing = !found.length; return; }
  v.messageIds = ours.map((x) => x.id);
  deps.warm?.();
  const set = { validators: c.snIsmValidators, threshold: RH_THRESHOLD };
  const bucketOf = (a: string) => deps.buckets.rh.find((x) => same(x.address, a))?.bucket;
  const metas: (Hex | null)[] = ours.map(() => null);
  const cps: (SignedCheckpoint | null)[][] = ours.map(() => set.validators.map(() => null));
  while (deps.now() - run.started < RELAY_RUN_MS) {
    const t0 = deps.now();
    // speed S4: the delivered check and every validator's bucket in the same round trip (a checkpoint once found is
    // kept); a message delivered meanwhile is simply not processed (the delivered re-check below decides)
    const [done] = await Promise.all([
      Promise.all(ours.map((x) => deps.snDelivered(x.id).catch(() => false))),
      Promise.all(ours.map(async (x, i) => {
        if (metas[i]) return;
        cps[i] = await Promise.all(set.validators.map((a, k) => {
          const b = bucketOf(a);
          return cps[i][k] ? Promise.resolve(cps[i][k]) : b ? deps.fetchCheckpoint(checkpointUrl(b, x.index)).catch(() => null) : Promise.resolve(null);
        }));
        metas[i] = await messageIdMetadata(x.msg, cps[i], set);
      })),
    ]);
    if (done.every(Boolean)) { v.delivered = true; return; }
    if (ours.every((_, i) => metas[i] || done[i])) break;
    await deps.sleep(pollGap(t0, deps.now()));
  }
  v.signedMs = deps.now() - run.started;
  for (let i = 0; i < ours.length; i++) {
    if (!metas[i] || (await deps.snDelivered(ours[i].id).catch(() => false))) continue;
    if (deps.claim && !(await deps.claim(ours[i].id).catch(() => false))) { v.error = "Another STARKPad process is delivering this: waiting."; continue; }
    try {
      const r = await deps.snProcess(metas[i]!, ours[i].msg);
      if (r.ok) v.snTx = r.tx;
      // 2026-12-16 live (buy 0xe5cce9bd1f): an outside relayer delivered in the same block, ours reverted "Mailbox:
      // already delivered", and the order kept OUR reverted tx as its delivery, so it waited for the 30 s restart. A
      // revert is only an error when the message is still not delivered.
      else if (!(await deps.snDelivered(ours[i].id).catch(() => false))) v.error = "The Starknet delivery reverted: retrying.";
    } catch (e) {
      // owner 2026-12-15: the cut-off reason hid why our delivery failed. An outside relayer that delivered in the same
      // seconds makes our send fail too: that is not a failure (the order goes on), so it is said plainly, not as an error.
      if (await deps.snDelivered(ours[i].id).catch(() => false)) continue;
      v.error = `The Starknet delivery failed (${short(e)}): retrying.`;
      deps.logFail?.(ours[i].id, e);
    }
  }
  v.delivered = (await Promise.all(ours.map((x) => deps.snDelivered(x.id).catch(() => false)))).every(Boolean);
  if (!v.delivered && !v.error) v.error = "Not signed yet: retrying.";
}

// ───────────────────────────── Starknet -> Robinhood ─────────────────────────────

/** Start (once) or read the release of a sale: the user's burn `snTx` into `expect.box` over `expect.router`. */
/** What a release must match, and (announce) the live sell order whose release the keeper announces first. */
export interface ReleaseExpect { router: Address; box: Address; amount: bigint; announce?: SellOrder; lateOnly?: boolean; sell?: SellPlan }
/** Audit round 3 R3-2: a live sale's checked Kyber route (built by the keeper's step: floor, fees, price gate) for the
 *  one-transaction path through the keeper relay. `value` = the surplus return's Hyperlane fee (0 = none). */
export interface SellPlan { venueId: number; data: Hex; value: bigint }
export const RESCUE_HOLD_NOTE = "A rescue was requested for this sale's box: the release waits until it is executed or vetoed.";
/** Never announce this close to the order's end (expectRelease reverts TooLate after it). */
export const ANNOUNCE_MARGIN_S = 10n;
/** Audit round 2 M-6: a LIVE sale is announced only with at least this long left (a burn 40 s before the end would
 *  be announced, released on the reserve and then returned: the reserve would serve a sale that never happens). */
export const ANNOUNCE_LIVE_LEFT_S = 120n;
/** Audit round 2 H-1, written against the contract fix (SStockGuardIsm: an announcement does not expire for the
 *  release it names; RhStockRoute.expectRelease: no TooLate). Pure.
 *  - announced: the release has a mark at all (any non-zero expectedAt: the contract no longer expires it).
 *  - canAnnounce: a live sale with ANNOUNCE_LIVE_LEFT_S left; or, after its end, a release that can never pass on the
 *    public part alone (its amount over the public capacity: a stuck release; ROUND2_WEB_FOLLOWUPS item 1). A late
 *    release that fits the public capacity is never announced (it passes on public room; announcing it would let late
 *    burns cycle the reserve, M-6). `lateOnly`: the keeper did not offer it as a live sale (past its end, under its
 *    floor, or its lane held): only the stuck case applies. */
export function announcePlan(p: { mark: bigint; nowS: bigint; until: bigint | null; amount: bigint; publicCapacity?: bigint; lateOnly?: boolean }): { announced: boolean; canAnnounce: boolean } {
  const announced = p.mark > 0n;
  if (announced || p.until === null) return { announced, canAnnounce: false };
  const live = !p.lateOnly && p.nowS + ANNOUNCE_LIVE_LEFT_S <= p.until;
  const stuck = p.nowS > p.until && p.publicCapacity !== undefined && p.amount > p.publicCapacity;
  return { announced, canAnnounce: live || stuck };
}
/** Audit round 3 R3-1: the announcement mark as the guard counts it (void at or before expectFloor). Pure. */
export const expectedMark = (at: bigint, floor: bigint) => (at > floor ? at : 0n);
export const ROOM_WAIT_NOTE = "Waiting for release room (the route's hourly limit).";
export const ROOM_PAUSED_NOTE = "Releases are paused for a safety check: your sale waits.";
/** May this release go now? `sale` = it is (or can be) announced, so the reserve counts beside the public part. */
export function releaseRoom(r: { available: bigint; availableSale: bigint; paused: boolean }, amount: bigint, sale: boolean): { ok: boolean; note?: string } {
  if (r.paused) return { ok: false, note: ROOM_PAUSED_NOTE };
  return amount <= r.available + (sale ? r.availableSale : 0n) ? { ok: true } : { ok: false, note: ROOM_WAIT_NOTE };
}
/** The order to announce, per release, as the keeper last gave it: a relay already running picks up an order that
 *  became announceable later (its quote reached the floor), and stops announcing once the keeper no longer offers it. */
const announces = new Map<string, { order?: SellOrder; lateOnly?: boolean; sell?: SellPlan }>();
export function relaySnToRh(c: RouteBConfig, snTx: string, expect: ReleaseExpect, deps: RelayDeps = liveDeps()): RelayView {
  const key = `sr:${BigInt(snTx).toString(16)}:${expect.box.toLowerCase()}`;
  announces.set(key, { order: expect.announce, lateOnly: expect.lateOnly, sell: expect.sell });
  if (announces.size > 2_000) announces.delete(announces.keys().next().value as string);
  return start(key, deps, (r) => runSnToRh(c, snTx, { ...expect, get announce() { return announces.get(key)?.order; }, get lateOnly() { return announces.get(key)?.lateOnly; }, get sell() { return announces.get(key)?.sell; } }, deps, r));
}
/** Audit round 3 R3-2: does this live sale go through the keeper relay in one transaction? Only with a relay in the
 *  config, the order offered as a live sale, a checked sell plan, and the send available. */
export const viaRelay = (c: Pick<RouteBConfig, "keeperRelay">, e: Pick<ReleaseExpect, "announce" | "lateOnly" | "sell">, deps: Pick<RelayDeps, "rhSellOrRevert">) =>
  !!(c.keeperRelay && e.announce && !e.lateOnly && e.sell && deps.rhSellOrRevert);

async function runSnToRh(c: RouteBConfig, snTx: string, expect: ReleaseExpect, deps: RelayDeps, run: Run) {
  const v = run.view;
  const events = await deps.snEvents(snTx);
  if (!events) { v.error = "Waiting for your Starknet transaction."; return; }
  const sToken = Object.values(c.stocks).find((s) => same(s.router, expect.router))?.sToken ?? (same(c.usdg.router, expect.router) ? c.usdg.sToken : null);
  const hit = sToken ? snBurnOf(events, { mailbox: STARKNET_WARP.mainnet.mailbox, sToken, router: expect.router, box: expect.box, amount: expect.amount }) : null;
  if (!hit) { v.error = "That Starknet transaction isn't this sale's burn."; return; }
  const id = messageId(hit.msg), message = encodeMessage(hit.msg);
  v.messageIds = [id];
  const tree = await deps.rhIsmTree(c.ism, message);
  const sn = deps.buckets.sn;
  const cps: (SignedCheckpoint | null)[] = sn.map(() => null);
  while (deps.now() - run.started < RELAY_RUN_MS) {
    const t0 = deps.now();
    // speed S4: the delivered check and the buckets in the same round trip
    const [isDone, got] = await Promise.all([
      deps.rhDelivered(id).catch(() => false),
      Promise.all(sn.map((x, k) => (cps[k] ? Promise.resolve(cps[k]) : deps.fetchCheckpoint(checkpointUrl(x.bucket, hit.index)).catch(() => null)))),
    ]);
    if (isDone) { v.delivered = true; v.held = false; return; }
    got.forEach((x, k) => { cps[k] = x; });
    const meta = await ismMetadata(tree, hit.msg, cps);
    if (!meta) { await deps.sleep(pollGap(t0, deps.now())); continue; }
    v.signedMs ??= deps.now() - run.started;
    // over the route's release limit (or paused) `verify` is false and `process` would only revert: wait for room
    // speed S5: the three reads this pass needs (release room, the announcement mark, the box's rescue state) are
    // made at once; each is still checked in its old order below, all from this same pass
    const a = expect.announce;
    const [levels, mark, rescueRead] = await Promise.all([
      deps.rhRoom(c.ism, expect.router).catch(() => null),
      a ? deps.rhExpected(c.ism, expect.router, expect.box, expect.amount).catch(() => 0n) : Promise.resolve(0n),
      a && deps.rhRescuePending ? deps.rhRescuePending(c.route, expect.box).catch(() => null) : Promise.resolve(false as boolean | null),
    ]);
    if (!levels) { v.held = true; v.error = "Couldn't read the release limit."; await deps.sleep(READ_RETRY_MS); continue; }
    // the reserve counts only for a sale that is announced already or still can be (its order's end not reached)
    const nowS = BigInt(Math.floor(deps.now() / 1000));
    const until = a ? (a.deadline < a.lsExpiry ? a.deadline : a.lsExpiry) : 0n;
    // audit round 2 H-1: written against the contract fix (an announcement doesn't expire; it can be made late for a
    // release stuck over the public capacity); M-6: a live one only with ANNOUNCE_LIVE_LEFT_S left
    const plan = announcePlan({ mark, nowS, until: a ? until : null, amount: expect.amount, publicCapacity: levels.capacity, lateOnly: expect.lateOnly });
    let announced = plan.announced; // 0 = never announced
    const canAnnounce = !!a && plan.canAnnounce;
    const room = releaseRoom(levels, expect.amount, announced || canAnnounce);
    if (!room.ok) { v.held = true; v.error = room.note; await deps.sleep(ROOM_RETRY_MS); continue; }
    // audit round 3 R3-2: never announce or deliver a sale's release while the user's rescue of that box is pending
    // (the sale would revert RescuePending after the reserve paid). Read in this pass, unknown = wait.
    if (a && deps.rhRescuePending) {
      const rp = rescueRead;
      if (rp !== false) { v.held = true; v.error = rp === null ? "Couldn't read the box's rescue state: waiting." : RESCUE_HOLD_NOTE; await deps.sleep(rp === null ? READ_RETRY_MS : ROOM_RETRY_MS); continue; }
    }
    if (deps.claim && !(await deps.claim(id).catch(() => false))) { v.error = "Another STARKPad process is delivering this: waiting."; await deps.sleep(ROOM_RETRY_MS); continue; }
    // audit round 3 R3-2: with a keeper relay, a live sale is announced, delivered and sold in ONE transaction
    // (sellOrRevert). If the sale cannot happen the whole transaction reverts (or the estimate refuses it): the
    // reserve is never used for a sale that did not happen. Never split into separate sends while live.
    const sp = expect.sell;
    if (a && sp && viaRelay(c, expect, deps)) {
      v.held = false;
      try {
        const r = await deps.rhSellOrRevert!(c.keeperRelay!, meta, message, a, sp.venueId, sp.data, sp.value);
        v.rhTx = r.tx;
        if (r.ok) { v.delivered = true; v.sold = true; v.error = undefined; return; }
        v.error = "The sale didn't go through (nothing moved): retrying.";
      } catch (e) {
        v.error = `The sale can't go through right now (${short(e)}): retrying.`;
      }
      if (await deps.rhDelivered(id).catch(() => false)) { v.delivered = true; return; }
      await deps.sleep(ROOM_RETRY_MS);
      continue;
    }
    if (a && c.keeperRelay && !expect.lateOnly && canAnnounce && !announced) {
      // a relay is configured but this pass has no checked sell plan: never announce a live sale in a separate send
      v.held = true; v.error = "Waiting for a price that meets your floor."; await deps.sleep(READ_RETRY_MS); continue;
    }
    if (a && !announced && canAnnounce) {
      // RhStockRoute.expectRelease, then the delivery: exactly the order RhKeeperRelay.sellOrRevert uses
      announced = await deps.rhExpect(c.route, a).then((r) => r.ok, () => false);
      // not announced (reverted, or the send failed): the release may only use the public part
      if (!announced && !releaseRoom(levels, expect.amount, false).ok) { v.held = true; v.error = ROOM_WAIT_NOTE; await deps.sleep(ROOM_RETRY_MS); continue; }
    }
    v.held = false;
    try {
      const r = await deps.rhProcess(meta, message);
      v.rhTx = r.tx;
      if (r.ok) { v.delivered = true; v.error = undefined; return; }
      v.error = "The delivery to the stock chain reverted: retrying.";
    } catch (e) {
      v.error = `The delivery to the stock chain failed (${short(e)}): retrying.`;
    }
    if (await deps.rhDelivered(id).catch(() => false)) { v.delivered = true; return; }
    await deps.sleep(ROOM_RETRY_MS);
  }
}

// ───────────────────────────── a user's own relay (Starknet audit M4) ─────────────────────────────

/** One delivery a user can send from any wallet of theirs: nothing here holds a key or sends. */
export type SelfRelayCall =
  | { chain: "starknet"; to: string; entrypoint: "process"; calldata: string[]; messageId: Hex }
  | { chain: "robinhood"; to: Address; function: "process"; data: Hex; messageId: Hex };
/** Stocks audit round 2, Starknet M4: the same relay logic with every send replaced by a captured call (`out`), no
 *  lease and no announcement (only STARKPad's keeper may announce; a sale over the public room waits for it). Used by
 *  scripts/stock-route-b-self-relay.mjs, which needs no STARKPad server, only public RPCs and the validators' buckets. */
export function selfRelayDeps(base: RelayDeps, out: SelfRelayCall[]): RelayDeps {
  const d: RelayDeps = {
    ...base,
    snProcess: async (meta, m) => {
      out.push({ chain: "starknet", to: STARKNET_WARP.mainnet.mailbox, entrypoint: "process", calldata: processCalldata(meta, m).map(String), messageId: messageId(m) });
      return { tx: "", ok: true };
    },
    rhProcess: async (meta, message) => {
      out.push({ chain: "robinhood", to: RH_MAILBOX, function: "process", data: encodeFunctionData({ abi: mailboxAbi, functionName: "process", args: [meta, message] }), messageId: keccak256(message) });
      return { tx: "0x" as Hex, ok: true };
    },
    rhExpect: async () => ({ tx: "0x" as Hex, ok: false }),
  };
  delete d.claim;
  return d;
}

// ───────────────────────────── the live chains ─────────────────────────────

const RH_RPC = () => [process.env.STOCK_ROUTE_B_RH_RPC, "https://rpc.mainnet.chain.robinhood.com"].filter((x): x is string => !!x);
/** Speed (owner 2026-12-15 "cut all the delays"): READS also fall back to two public endpoints, measured 8/8 OK at
 *  0.18 s and 0.40 s while the one we had failed reads mid-order. They see read calls only (contract reads, receipts,
 *  logs: public data, no key, no user data beyond public addresses). Sends stay on RH_RPC (the wallet client below). */
export const RH_READ_FALLBACKS = ["https://robinhood.drpc.org", "https://4663.rpc.thirdweb.com"] as const;
export const RH_READ_TIMEOUT_MS = 2_000;
export const rhReadRpcs = (own: readonly string[] = RH_RPC()) => [...new Set([...own, ...RH_READ_FALLBACKS])];
let pc: ReturnType<typeof createPublicClient> | null = null;
export const rhClient = () => (pc ??= createPublicClient({ pollingInterval: 100, transport: fallback(rhReadRpcs().map((u) => http(u, { retryCount: 0, timeout: RH_READ_TIMEOUT_MS })), { retryCount: 1 }) }));
const keeperKey = () => {
  if ((process.env.STOCK_ROUTE_B_ROLE ?? "").trim().toLowerCase() !== "keeper") return null; // audit M5 + round 2 M-7: only the keeper role sends (unset = web)
  const k = (process.env.STOCK_ROUTE_B_KEEPER_KEY || "").trim();
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null;
};

/** The keeper key's address (null = not the keeper role or no key). Audit round 3 R3-2: the relay path is used only
 *  when this is the config's keeperRelayOperator. */
export const keeperAddress = (): Address | null => { const key = keeperKey(); return key ? privateKeyToAccount(key).address : null; };

let sendChain: Promise<unknown> = Promise.resolve();
/** Audit round 2 L-14: the most gas one keeper send may use by the node's own estimate (a box action or a Hyperlane
 *  process is a few million at most on Robinhood Chain, an Arbitrum chain whose gas also counts the parent chain's
 *  data cost), and the highest fee per gas it pays (env STOCK_ROUTE_B_MAX_GWEI, default 5 gwei; Robinhood
 *  Chain's normal fee is a small fraction of that). Above the ceiling nothing is sent: the action waits. */
export const RH_GAS_MAX = 15_000_000n;
export const rhMaxFeeWei = () => { const g = Number(process.env.STOCK_ROUTE_B_MAX_GWEI); return BigInt(Math.round((Number.isFinite(g) && g > 0 ? g : 5) * 1e9)); };
/** Every Robinhood send from the keeper key goes through here, one at a time (no two sends race for a nonce).
 *  `nonce` given = a replacement of that pending send, at 30% higher fees. Audit round 2 M-7: refused unless this
 *  process is the keeper and every kill switch is off, read at the moment of the send. */
export function rhKeeperWrite(p: { address: Address; abi: Abi; functionName: string; args: readonly unknown[]; value?: bigint; nonce?: number }): Promise<{ hash: Hex; nonce: number }> {
  const go = async () => {
    const no = await sendRefused();
    if (no) throw Object.assign(new Error(`Nothing is sent: ${no}.`), { status: 503 });
    const k = keeperKey();
    if (!k) throw Object.assign(new Error("The keeper is offline."), { status: 503 });
    const account = privateKeyToAccount(k);
    const w = createWalletClient({ account, transport: fallback(RH_RPC().map((u) => http(u))) });
    // speed (docs/STOCK_ROUTE_B_SPEED.md S6): the nonce, the fee and the gas estimate are three independent reads, made
    // at once (they used to be three round trips one after another); the checks below run in the same order as before
    const [n, fees, est] = await keeperSendReads({
      nonce: () => (p.nonce !== undefined ? Promise.resolve(p.nonce) : rhClient().getTransactionCount({ address: account.address, blockTag: "pending" })),
      fees: () => rhClient().estimateFeesPerGas(),
      // the estimate is also where a revert surfaces (with its data, for routeRevertWords)
      estimate: () => rhClient().estimateContractGas({ account, address: p.address, abi: p.abi, functionName: p.functionName, args: p.args, value: p.value ?? 0n } as never),
    }, (f) => {
      const maxFee = f?.maxFeePerGas ? (p.nonce === undefined ? f.maxFeePerGas : (f.maxFeePerGas * 13n) / 10n) : null;
      if (maxFee !== null && maxFee > rhMaxFeeWei()) throw Object.assign(new Error("The stock chain's gas price is far above normal: waiting for it to come back down."), { status: 503 });
    });
    const bump = (x: bigint) => (p.nonce === undefined ? x : (x * 13n) / 10n);
    const maxFee = fees?.maxFeePerGas ? bump(fees.maxFeePerGas) : null;
    if (est > RH_GAS_MAX) throw Object.assign(new Error(`The send would use ${est} gas, over the keeper's cap: not sent.`), { status: 503 });
    // chainId given (Robinhood Chain, 4663): viem signs at once instead of asking the node (eth_fillTransaction,
    // eth_chainId: two round trips per send)
    const hash = await w.writeContract({
      chain: null, chainId: RH_CHAIN_ID, address: p.address, abi: p.abi, functionName: p.functionName, args: p.args, value: p.value ?? 0n, nonce: n, gas: (est * 12n) / 10n,
      ...(maxFee !== null ? { maxFeePerGas: maxFee, maxPriorityFeePerGas: bump(fees!.maxPriorityFeePerGas ?? 0n) } : {}),
    } as never);
    return { hash, nonce: n };
  };
  // audit M5: one sender per keeper key across PROCESSES too (the nonce read and the send, under a store lease)
  const leased = async () => {
    if (!(await waitLease(SEND_LEASE, SEND_LEASE_MS, SEND_LEASE_WAIT_MS))) throw Object.assign(new Error("The keeper is busy in another process."), { status: 503 });
    try { return await go(); } finally { await dropLease(SEND_LEASE); }
  };
  const r = sendChain.then(leased, leased);
  sendChain = r.catch(() => {});
  return r;
}
const SEND_LEASE = "send:rh", SEND_LEASE_MS = 20_000, SEND_LEASE_WAIT_MS = 10_000;
/** Speed S6: the keeper send's three reads at once. Outcome order is the old sequential one: a nonce failure first,
 *  then the fee ceiling (`feeCheck`, which throws), then the estimate (a revert). An unreadable fee is null (as before). */
export async function keeperSendReads<F>(r: { nonce(): Promise<number>; fees(): Promise<F>; estimate(): Promise<bigint> }, feeCheck: (f: F | null) => void): Promise<[number, F | null, bigint]> {
  const [n, f, e] = await Promise.allSettled([r.nonce(), r.fees(), r.estimate()]);
  if (n.status === "rejected") throw n.reason;
  const fees = f.status === "fulfilled" ? f.value : null;
  feeCheck(fees);
  if (e.status === "rejected") throw e.reason;
  return [n.value, fees, e.value];
}
/** The keeper account's next nonce as MINED (blockTag latest): a pending send whose nonce is below it can never land
 *  (audit M4). null = no keeper key. */
export async function rhKeeperNonce(): Promise<number | null> {
  const k = keeperKey();
  if (!k) return null;
  return rhClient().getTransactionCount({ address: privateKeyToAccount(k).address, blockTag: "latest" });
}

/** A Starknet transaction's outcome: "success" once executed (pre-confirmed or later), "reverted", or null (unknown yet). */
export async function snTxStatus(tx: string): Promise<"success" | "reverted" | null> {
  const r = await snRpc<{ execution_status?: string; finality_status?: string }>("starknet_getTransactionReceipt", { transaction_hash: tx }).catch(() => null);
  if (!r?.execution_status) return null;
  if (r.execution_status === "REVERTED") return "reverted";
  return r.execution_status === "SUCCEEDED" && /PRE_CONFIRMED|ACCEPTED_ON_L2|ACCEPTED_ON_L1/.test(r.finality_status ?? "") ? "success" : null;
}

async function ismTree(ism: Address, message: Hex, depth = 0): Promise<IsmNode> {
  if (depth > 6) return { type: "unsupported" };
  const read = <T>(functionName: string, args: readonly unknown[] = []) => rhClient().readContract({ address: ism, abi: ismWalkAbi, functionName, args } as never) as Promise<T>;
  const t = Number(await read<number>("moduleType"));
  if (t === ISM_ROUTING) return { type: "routing", next: await ismTree(await read<Address>("route", [message]), message, depth + 1) };
  if (t === ISM_AGGREGATION) {
    const [mods, th] = await read<[Address[], number]>("modulesAndThreshold", [message]);
    return { type: "aggregation", modules: await Promise.all(mods.map((m) => ismTree(m, message, depth + 1))), threshold: Number(th) };
  }
  if (t === ISM_MESSAGE_ID_MULTISIG) {
    const [vals, th] = await read<[Address[], number]>("validatorsAndThreshold", [message]);
    return { type: "messageId", validators: [...vals], threshold: Number(th) };
  }
  if (t === ISM_NULL) return { type: "null" };
  return { type: "unsupported" };
}

let snSendChain: Promise<unknown> = Promise.resolve();
/** Speed S7: how long a Starknet tip estimate is reused (starknet.js's own default tip = recommendedTip, re-read per
 *  call before). Past SN_TIP_REFRESH_MS a reuse also starts a background refresh. */
export const SN_TIP_FRESH_MS = 15_000, SN_TIP_REFRESH_MS = 5_000;
/** A value read at most once per `freshMs` (with a background refresh after `refreshMs`); a failed read is not kept. */
export function freshCache<T>(freshMs: number, refreshMs: number) {
  let v: { at: number; val: T } | null = null;
  let flight: Promise<T> | null = null;
  const load = (read: () => Promise<T>, now: number) => (flight ??= read().then((val) => { v = { at: now, val }; return val; }).finally(() => { flight = null; }));
  return {
    get(read: () => Promise<T>, now: number): Promise<T> {
      if (v && now - v.at < freshMs) {
        if (now - v.at >= refreshMs) void load(read, now).catch(() => {});
        return Promise.resolve(v.val);
      }
      return load(read, now);
    },
    reset() { v = null; flight = null; },
  };
}
const snTips = freshCache<bigint>(SN_TIP_FRESH_MS, SN_TIP_REFRESH_MS);
const relayers = new Map<string, { key: string; provider: RpcProvider; acct: Account }>();
function relayerAccount(node: string, address: string, signer: string) {
  const key = `${node}|${address}|${keccak256(`0x${Buffer.from(signer).toString("hex")}` as Hex)}`;
  let relayer = relayers.get(node);
  if (!relayer || relayer.key !== key) {
    const provider = new RpcProvider({ nodeUrl: node });
    // 2026-12-15 measured live (owner: "orders take more than 30 seconds"): without cairoVersion starknet.js reads the
    // account's whole class (starknet_getClassAt) before its first send, and that read failed on every delivery of two
    // real buys ("The Starknet delivery failed (RPC: starknet_getClassAt ...)"), so each waited ~32 s for an outside
    // relayer. Every account that can send today's transactions is Cairo 1, so the read is skipped.
    relayer = { key, provider, acct: new Account({ provider, address, signer, cairoVersion: "1" }) };
    relayers.set(node, relayer);
  }
  return relayer;
}
/** u108 (2026-12-16 live: the keeper's start line said deployed=unknown while every public node answered; the first
 *  node, the owner's own, was refusing, and every delivery used only that node). A node's own trouble (quota spent,
 *  rate limit, down, timed out): the send moves to the next node. A refusal about the transaction itself is not one. */
export const SN_SEND_NODES = 3;
export const snNodeTrouble = (e: unknown): boolean =>
  /fetch failed|timed? ?out|timeout|aborted|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|\b(401|402|403|429|500|502|503|504)\b|too many|rate.?limit|capacity|quota|spending|exceeded your|monthly|unauthori[sz]ed|forbidden|bad gateway|service unavailable|-32005|-32029|-32603|invalid json|unexpected token|<html/i
    .test(e instanceof Error ? `${e.message} ${(e as { cause?: unknown }).cause ?? ""}` : String(e));
/** Runs `send` on each node in turn until one takes it. Only node trouble moves on (and benches that node for every
 *  other reader); any other error is the transaction's own and is thrown at once. Safe to repeat: nothing was accepted
 *  by a node that failed before it returned a hash, and the relayer's nonce lets only one of any two through. */
export async function overSnNodes<T>(nodes: readonly string[], send: (node: string) => Promise<T>, bench: (node: string) => void = snNodeRefused): Promise<T> {
  let last: unknown = new Error("No Starknet node answered.");
  for (const node of nodes) {
    try { return await send(node); } catch (e) {
      last = e;
      if (!snNodeTrouble(e)) throw e;
      bench(node);
    }
  }
  throw last;
}
/** Speed S7: warm the tip while a relay waits for signatures (its first delivery then pays no tip reads). */
export const warmSnTip = () => {
  const node = starknetNodes()[0];
  void snTips.get(() => new RpcProvider({ nodeUrl: node }).getEstimateTip().then((t) => BigInt(t.recommendedTip)), Date.now()).catch(() => {});
};
/** STRK on Starknet (fee token for the relayer's v3 transactions). */
const SN_STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** The full reason (up to 600 chars) and the relayer's PUBLIC address, whether it is deployed and its STRK balance.
 *  Never the key. Runs only after a failed delivery and on keeper start (logRelayerStatus). */
export const failLine = (id: string, e: unknown, st: { address: string; deployed: boolean | null; strk: string | null }) =>
  `${new Date().toISOString().slice(0, 19)} [route-b keeper] delivery ${id.slice(0, 12)} failed: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 600)} | relayer ${st.address} deployed=${st.deployed ?? "unknown"} strk=${st.strk ?? "unknown"}`;
export async function relayerStatus(): Promise<{ address: string; deployed: boolean | null; strk: string | null } | null> {
  const address = process.env.MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET;
  if (!address) return null;
  const [deployed, strk] = await Promise.all([
    // every node in turn (snRpc), not only the first: one refusing node read as "unknown" on 2026-12-16
    snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: address }).then(() => true, (e) => (/not found|contract not found|\b20\b/i.test(`${(e as { code?: unknown })?.code ?? ""} ${(e as Error)?.message ?? e}`) ? false : null)),
    snCall(SN_STRK, "balanceOf", [address]).then((r) => (Number(BigInt(r[0]) + (BigInt(r[1] ?? "0") << 128n)) / 1e18).toFixed(4), () => null),
  ]);
  return { address, deployed, strk };
}
async function logRelayerFail(id: string, e: unknown) {
  const st = await relayerStatus().catch(() => null);
  console.log(failLine(id, e, st ?? { address: "not configured", deployed: null, strk: null }));
}
/** Keeper start: one line with the relayer's public address, deployed and STRK balance (owner 2026-12-15). */
export async function logRelayerStatus() {
  const st = await relayerStatus().catch(() => null);
  console.log(`${new Date().toISOString().slice(0, 19)} [route-b keeper] relayer ${st ? `${st.address} deployed=${st.deployed ?? "unknown"} strk=${st.strk ?? "unknown"}` : "not configured"}`);
}
/** A delivery's lease: longer than one process call and its receipt wait, short enough that a dead holder is replaced. */
const RELAY_CLAIM_MS = 45_000;
export function liveDeps(): RelayDeps {
  const W = STARKNET_WARP.mainnet;
  return {
    buckets: { rh: RH_VALIDATORS, sn: SN_VALIDATORS },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fetchCheckpoint: async (url) => {
      const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(3_000) }).catch(() => null);
      return r?.ok ? ((await r.json().catch(() => null)) as SignedCheckpoint | null) : null;
    },
    rhReceiptLogs: async (tx) => (await rhClient().getTransactionReceipt({ hash: tx })).logs,
    // the last closed block, then the one being built (a delivery seconds old is there first; our own sends count
    // PRE_CONFIRMED as done too)
    snDelivered: async (id) => {
      const at = async (b: string) => BigInt((await snCall(W.mailbox, "delivered", u256(BigInt(id)), b))[0]) !== 0n;
      return (await at("latest")) || (await at("pre_confirmed").catch(() => false));
    },
    logFail: (id, e) => { void logRelayerFail(id, e); },
    // audit L11: one Starknet delivery at a time from this process (two at once collide on the relayer's nonce)
    snProcess: (meta, m) => {
      const go = async () => {
        // audit round 2 M-7: the Starknet relayer sends only from the keeper role with every kill switch off
        const no = await sendRefused();
        if (no) throw new Error(`Nothing is sent: ${no}.`);
        const address = process.env.MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET, signer = process.env.MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET;
        if (!address || !signer) throw new Error("The Starknet relayer isn't configured.");
        // speed S7: one provider + account per node and relayer (its chain id and class are read once, not per
        // delivery), and the tip starknet.js would compute anyway (getEstimateTip, 4 block reads) kept SN_TIP_FRESH_MS
        // u108: the first node that takes the transaction (a refusing node is skipped and benched); the receipt is
        // then watched on the node that took it
        const { provider, r } = await overSnNodes(starknetNodes().slice(0, SN_SEND_NODES), async (node) => {
          const { provider, acct } = relayerAccount(node, address, signer);
          const tip = await snTips.get(() => provider.getEstimateTip().then((t) => BigInt(t.recommendedTip)), Date.now()).catch(() => undefined);
          return { provider, r: await acct.execute([{ contractAddress: W.mailbox, entrypoint: "process", calldata: processCalldata(meta, m) }], tip === undefined ? {} : { tip }) };
        });
        const rc = await provider.waitForTransaction(r.transaction_hash, { retryInterval: 300, successStates: ["PRE_CONFIRMED", "ACCEPTED_ON_L2", "ACCEPTED_ON_L1"] as never });
        return { tx: r.transaction_hash, ok: (rc as { execution_status?: string }).execution_status !== "REVERTED" };
      };
      const r = snSendChain.then(go, go);
      snSendChain = r.catch(() => {});
      return r;
    },
    snEvents: async (tx) => {
      const r = await snRpc<{ execution_status?: string; events?: SnEvent[] }>("starknet_getTransactionReceipt", { transaction_hash: tx }).catch(() => null);
      return r?.execution_status === "SUCCEEDED" ? (r.events ?? []) : null;
    },
    rhDelivered: (id) => rhClient().readContract({ address: RH_MAILBOX, abi: mailboxAbi, functionName: "delivered", args: [id] }),
    rhIsmTree: (ism, message) => ismTree(ism, message),
    rhRoom: async (ism, router) => {
      const [available, availableSale, paused, b] = await Promise.all([
        rhClient().readContract({ address: ism, abi: guardIsmAbi, functionName: "available", args: [router] }),
        rhClient().readContract({ address: ism, abi: guardIsmAbi, functionName: "availableSale", args: [router] }),
        rhClient().readContract({ address: ism, abi: guardIsmAbi, functionName: "paused" }),
        rhClient().readContract({ address: ism, abi: guardIsmAbi, functionName: "bucket", args: [router] }),
      ]);
      // bucket(router)[0]: the PUBLIC part's capacity (what a release may ever take without an announcement)
      return { available, availableSale, paused, capacity: (b as readonly bigint[])[0] };
    },
    // audit round 3 R3-1: an announcement at or before expectFloor is void (guardian voidExpected): read as 0
    rhExpected: async (ism, router, box, amount) => {
      const [at, floor] = await Promise.all([
        rhClient().readContract({ address: ism, abi: guardIsmAbi, functionName: "expectedAt", args: [releaseKey(router, box, amount)] }),
        rhClient().readContract({ address: ism, abi: guardIsmAbi, functionName: "expectFloor" }),
      ]);
      return expectedMark(BigInt(at), BigInt(floor));
    },
    rhRescuePending: (route, box) => rhClient().readContract({ address: route, abi: routeAbi, functionName: "rescuePending", args: [box] }),
    rhSellOrRevert: async (relay, meta, message, order, venueId, route, value) => {
      const { hash } = await rhKeeperWrite({ address: relay, abi: keeperRelayAbi, functionName: "sellOrRevert", args: [meta, message, order, venueId, route, value], value });
      const rc = await rhClient().waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 100 });
      return { tx: hash, ok: rc.status === "success" };
    },
    rhExpect: async (route, order) => {
      const { hash } = await rhKeeperWrite({ address: route, abi: routeAbi, functionName: "expectRelease", args: [order] });
      const rc = await rhClient().waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 100 });
      return { tx: hash, ok: rc.status === "success" };
    },
    claim: (id) => takeLease(`relay:${id.toLowerCase()}`, RELAY_CLAIM_MS),
    warm: warmSnTip,
    rhProcess: async (meta, message) => {
      const { hash } = await rhKeeperWrite({ address: RH_MAILBOX, abi: mailboxAbi, functionName: "process", args: [meta, message] });
      const rc = await rhClient().waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 100 });
      return { tx: hash, ok: rc.status === "success" };
    },
  };
}
