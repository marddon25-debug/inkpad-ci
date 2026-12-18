// The Stellar pad's incremental indexer: pulls getEvents pages for the pad (trades, launches) and
// for one token at a time (transfer/mint/burn), and folds them into durable blobs through an
// injected store (the server passes lib/server/kv.ts; tests pass a Map). No server-only import
// here so the whole path runs under `node --test` against a fake RPC.
import type { StellarConfig } from "../chains";
import { decodePadEvent, decodeRawEvent, decodeTokenEvent, type DecodedRawEvent } from "./codec";
import {
  advanceStream, applyMoves, emptyHolders, emptyStream, emptyTrades, ledgerOfId, mergeTrades, planResume,
  type Gap, type HoldersBlob, type PadItem, type ResumePlan, type Stream, type TokenMove, type TradesBlob,
} from "./history";
import type { RawEventsPage } from "./rpc";

export interface HistoryStore {
  read<T>(key: string, empty: T): Promise<{ v: T; read: boolean }>;
  mutate<T, R>(key: string, empty: () => T, apply: (cur: T) => { next?: T; result: R }): Promise<R>;
}
export interface EventRpc { call<T>(method: string, params?: unknown): Promise<T> }
export interface IndexDeps { rpc: EventRpc; store: HistoryStore; now?: () => number }

type Cfg = Pick<StellarConfig, "key" | "padId">;

export const padStreamKey = (cfg: Cfg) => `stellar:${cfg.key}:pad:${cfg.padId}`;
export const tradesKey = (cfg: Cfg, token: string) => `stellar:${cfg.key}:trades:${token}`;
export const holdersKey = (cfg: Cfg, token: string) => `stellar:${cfg.key}:holders:${token}`;

export const EVENT_LIMIT = 1000;
export const MAX_PAGES = 24;

export class UnreadStoreError extends Error {
  status = 503;
  constructor(key: string) { super(`the history store could not be read (${key.split(":").slice(0, 3).join(":")})`); }
}

/** The RPC's event window. */
export async function eventWindow(rpc: EventRpc): Promise<{ oldest: number; latest: number }> {
  const h = await rpc.call<{ latestLedger: number; oldestLedger: number }>("getHealth");
  return { oldest: Number(h.oldestLedger), latest: Number(h.latestLedger) };
}

export interface ScanResult { events: DecodedRawEvent[]; cursor: string | null; reached: number; latest: number; caughtUp: boolean; startedAt: number; gap?: Gap }

/**
 * Page through getEvents from `plan` until caught up with the latest ledger or `maxPages`. One RPC
 * call scans a bounded ledger range and returns a cursor, so an empty page is not "the end".
 * A start the RPC refuses as out of range is re-planned once from the window's oldest ledger,
 * with the skipped range recorded as a gap.
 */
export async function scanEvents(rpc: EventRpc, contractIds: string[], plan: ResumePlan, opts: { maxPages?: number; limit?: number; window?: { oldest: number; latest: number } } = {}): Promise<ScanResult> {
  const limit = opts.limit ?? EVENT_LIMIT;
  const filters = [{ type: "contract", contractIds }];
  let p: ResumePlan = plan;
  let gap = plan.gap;
  const events: DecodedRawEvent[] = [];
  let cursor: string | null = p.cursor ?? null;
  let reached = p.cursor ? ledgerOfId(p.cursor) : Math.max(0, (p.startLedger ?? 1) - 1);
  const startedAt = p.cursor ? ledgerOfId(p.cursor) + 1 : p.startLedger ?? 0;
  let latest = reached;
  let replanned = false;
  for (let i = 0; i < (opts.maxPages ?? MAX_PAGES); i++) {
    const params = cursor ? { filters, pagination: { cursor, limit } } : { startLedger: p.startLedger, filters, pagination: { limit } };
    let page: RawEventsPage;
    try {
      page = await rpc.call<RawEventsPage>("getEvents", params);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (!replanned && /startLedger|start ledger|cursor|oldest|out of range|must be between/i.test(msg)) {
        replanned = true;
        const w = await eventWindow(rpc);
        const from = cursor ? ledgerOfId(cursor) + 1 : p.startLedger ?? w.oldest;
        if (from < w.oldest) gap = { from, to: w.oldest - 1, note: "the RPC no longer keeps these ledgers' events" };
        p = { startLedger: Math.max(from, w.oldest) };
        cursor = null;
        continue;
      }
      throw e;
    }
    latest = page.latestLedger;
    for (const raw of page.events) {
      const d = decodeRawEvent(raw);
      if (d.ok) events.push(d);
    }
    const next = page.cursor || page.events[page.events.length - 1]?.id || cursor;
    const stuck = next === cursor && page.events.length === 0;
    cursor = next ?? null;
    reached = Math.max(reached, ledgerOfId(cursor));
    if (reached >= page.latestLedger || stuck) return { events, cursor, reached, latest, caughtUp: true, startedAt, gap };
  }
  return { events, cursor, reached, latest, caughtUp: false, startedAt, gap };
}

const inflight = new Map<string, Promise<unknown>>();
function once<T>(key: string, job: () => Promise<T>): Promise<T> {
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const p = job().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export interface PadSync { stream: Stream; tokens: string[]; caughtUp: boolean; latest: number }

/** Bring the pad stream (and every touched token's trades blob) up to date. */
export function syncPad(deps: IndexDeps, cfg: Cfg, opts: { maxPages?: number } = {}): Promise<PadSync> {
  return once(`pad:${padStreamKey(cfg)}`, async () => {
    const key = padStreamKey(cfg);
    const snap = await deps.store.read<Stream>(key, emptyStream());
    if (!snap.read) throw new UnreadStoreError(key);
    const w = await eventWindow(deps.rpc);
    const plan = planResume(snap.v, w.oldest, w.latest, null);
    const scan = await scanEvents(deps.rpc, [cfg.padId], plan, { maxPages: opts.maxPages, window: w });
    const byToken = new Map<string, PadItem[]>();
    let lastId = snap.v.lastId;
    for (const e of scan.events) {
      if (e.contract !== cfg.padId) continue;
      if (e.id > lastId) lastId = e.id;
      const ev = decodePadEvent(e.topics, e.data);
      if (!ev || (ev.kind !== "trade" && ev.kind !== "launched")) continue;
      const list = byToken.get(ev.token) ?? [];
      list.push(ev.kind === "trade"
        ? { id: e.id, ledger: e.ledger, ts: e.ts, tx: e.tx, kind: "trade", trade: ev }
        : { id: e.id, ledger: e.ledger, ts: e.ts, tx: e.tx, kind: "launched" });
      byToken.set(ev.token, list);
    }
    // Token blobs first: if this run dies before the cursor moves, the next one replays the range
    // and each blob's lastId drops what it already holds.
    for (const [token, items] of byToken) {
      await deps.store.mutate<TradesBlob, number>(tradesKey(cfg, token), () => emptyTrades(token), (cur) => {
        const { next, added } = mergeTrades(cur, items);
        return next === cur ? { result: 0 } : { next, result: added };
      });
    }
    const now = (deps.now ?? Date.now)();
    const stream = await deps.store.mutate<Stream, Stream>(key, emptyStream, (cur) => {
      if (cur.lastId >= lastId && cur.ledger >= scan.reached && !scan.gap) return { result: cur };
      const next = advanceStream(cur, { cursor: cur.ledger > scan.reached ? cur.cursor : scan.cursor, lastId, ledger: scan.reached, startedAt: scan.startedAt, gap: scan.gap, now });
      return { next, result: next };
    });
    return { stream, tokens: [...byToken.keys()], caughtUp: scan.caughtUp, latest: scan.latest };
  });
}

export interface TokenSync { blob: HoldersBlob; caughtUp: boolean; latest: number }

/** Bring one token's holder replay up to date. `launchLedger` (from its trades blob) is where a
 *  fresh stream starts; unknown = the RPC window's oldest ledger (recorded as partial). */
export function syncToken(deps: IndexDeps, cfg: Cfg, token: string, launchLedger: number | null, opts: { maxPages?: number } = {}): Promise<TokenSync> {
  return once(`tok:${holdersKey(cfg, token)}`, async () => {
    const key = holdersKey(cfg, token);
    const snap = await deps.store.read<HoldersBlob>(key, emptyHolders(token));
    if (!snap.read) throw new UnreadStoreError(key);
    const w = await eventWindow(deps.rpc);
    const plan = planResume(snap.v.stream, w.oldest, w.latest, launchLedger);
    const scan = await scanEvents(deps.rpc, [token], plan, { maxPages: opts.maxPages, window: w });
    const moves: { id: string; move: TokenMove }[] = [];
    for (const e of scan.events) {
      if (e.contract !== token) continue;
      const t = decodeTokenEvent(e.topics, e.data);
      if (t) moves.push({ id: e.id, move: t });
    }
    const now = (deps.now ?? Date.now)();
    const blob = await deps.store.mutate<HoldersBlob, HoldersBlob>(key, () => emptyHolders(token), (cur) => {
      const r = applyMoves(cur, moves);
      const cursorAhead = cur.stream.ledger > scan.reached;
      if (!r.applied && cursorAhead && !scan.gap) return { result: cur };
      const stream = advanceStream(cur.stream, { cursor: cursorAhead ? cur.stream.cursor : scan.cursor, lastId: r.lastId, ledger: scan.reached, startedAt: scan.startedAt, gap: scan.gap, now });
      const next: HoldersBlob = { ...cur, balances: r.balances, fromMint: r.fromMint, inconsistent: r.inconsistent, stream };
      return { next, result: next };
    });
    return { blob, caughtUp: scan.caughtUp, latest: scan.latest };
  });
}
