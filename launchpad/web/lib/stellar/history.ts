// Incremental history for the Stellar pad, pure (no I/O): stream cursors, resume planning across
// the RPC's retention window (~7 days of events), trade merging and holder replay. The server
// (lib/server/stellar/history.ts) feeds it getEvents pages and stores the blobs in durable KV.
//
// Event ids are "<19-digit TOID>-<10-digit index>", so string order is chain order and one
// `lastId` per blob is enough to drop anything already applied (a replayed page, a racing
// instance). A gap is RECORDED, never papered over: when a cursor fell out of the RPC window, or
// a stream began after its token launched, the result says "partial" instead of looking complete.

export interface Gap { from: number; to: number; note: string }

export interface Stream {
  cursor: string | null;
  /** Highest event id applied. */
  lastId: string;
  /** Ledger the stream is caught up to. */
  ledger: number;
  /** First ledger this stream ever scanned. */
  started: number;
  gaps: Gap[];
  updatedAt: number;
}

export const emptyStream = (): Stream => ({ cursor: null, lastId: "", ledger: 0, started: 0, gaps: [], updatedAt: 0 });

/** The ledger an event id or a getEvents cursor points into (TOID >> 32). */
export function ledgerOfId(id: string | null | undefined): number {
  const m = /^(\d+)-\d+$/.exec(id ?? "");
  return m ? Number(BigInt(m[1]) >> 32n) : 0;
}

export const idAfter = (id: string, lastId: string) => lastId === "" || id > lastId;

export interface ResumePlan { cursor?: string; startLedger?: number; gap?: Gap }

/**
 * Where a stream continues, given the RPC's window [oldest, latest]. `startHint` is the ledger a
 * fresh stream should start at (a token's launch); null = start at the window's oldest ledger.
 */
export function planResume(s: Stream, oldest: number, latest: number, startHint: number | null): ResumePlan {
  if (s.cursor) {
    const at = ledgerOfId(s.cursor);
    if (at + 1 >= oldest) return { cursor: s.cursor };
    return { startLedger: oldest, gap: { from: at + 1, to: oldest - 1, note: "the RPC no longer keeps these ledgers' events" } };
  }
  const want = startHint ?? oldest;
  if (want < oldest) return { startLedger: oldest, gap: { from: want, to: oldest - 1, note: "older than the RPC's event window" } };
  return { startLedger: Math.min(want, Math.max(oldest, latest)) };
}

/** Fold a scanned page range into the stream. */
export function advanceStream(s: Stream, p: { cursor: string | null; lastId: string; ledger: number; startedAt: number; gap?: Gap; now: number }): Stream {
  const gaps = p.gap ? [...s.gaps, p.gap].slice(-50) : s.gaps;
  return {
    cursor: p.cursor ?? s.cursor,
    lastId: p.lastId > s.lastId ? p.lastId : s.lastId,
    ledger: Math.max(s.ledger, p.ledger),
    started: s.started || p.startedAt,
    gaps,
    updatedAt: p.now,
  };
}

// ── trades ────────────────────────────────────────────────────────────────────────────────────
export interface TradeRec {
  id: string;
  ledger: number;
  ts: number;
  tx: string;
  trader: string;
  isBuy: boolean;
  /** Buy: XLM the trader paid (incl. fee). Sell: XLM received (after fee). Stroops. */
  xlm: string;
  tokens: string;
  fee: string;
  /** Curve state after the trade (price = vN / vT). */
  vN: string;
  vT: string;
  graduated: boolean;
}

export interface TradesBlob {
  token: string;
  lastId: string;
  trades: TradeRec[];
  /** Ledger of the `launched` event, when this index saw it (=> complete from launch). */
  launchLedger: number | null;
  launchTs: number | null;
  /** Oldest trades dropped to keep the blob bounded. */
  dropped: number;
}

export const emptyTrades = (token: string): TradesBlob => ({ token, lastId: "", trades: [], launchLedger: null, launchTs: null, dropped: 0 });
export const TRADES_CAP = 3000;

export interface TradeEventLike { isBuy: boolean; xlm: bigint; tokens: bigint; fee: bigint; vN: bigint; vT: bigint; graduated: boolean; trader: string; ts: number }

export function tradeRec(id: string, ledger: number, ts: number, tx: string, ev: TradeEventLike): TradeRec {
  // Event `xlm` is NET added on a buy and GROSS taken on a sell (pad/src/lib.rs Trade).
  const paid = ev.isBuy ? ev.xlm + ev.fee : ev.xlm - ev.fee;
  return {
    id, ledger, ts: ev.ts || ts, tx, trader: ev.trader, isBuy: ev.isBuy, xlm: paid.toString(), tokens: ev.tokens.toString(),
    fee: ev.fee.toString(), vN: ev.vN.toString(), vT: ev.vT.toString(), graduated: ev.graduated,
  };
}

export interface PadItem { id: string; ledger: number; ts: number; tx: string; kind: "trade" | "launched"; trade?: TradeEventLike }

/** Merge one token's new pad items (ids at or below lastId are dropped). */
export function mergeTrades(blob: TradesBlob, items: PadItem[], cap = TRADES_CAP): { next: TradesBlob; added: number } {
  const fresh = items.filter((i) => idAfter(i.id, blob.lastId)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!fresh.length) return { next: blob, added: 0 };
  const seen = new Set<string>();
  const add: TradeRec[] = [];
  let launchLedger = blob.launchLedger;
  let launchTs = blob.launchTs;
  for (const it of fresh) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    if (it.kind === "launched") {
      launchLedger = launchLedger ?? it.ledger;
      launchTs = launchTs ?? it.ts;
    } else if (it.trade) add.push(tradeRec(it.id, it.ledger, it.ts, it.tx, it.trade));
  }
  const all = [...blob.trades, ...add];
  const drop = Math.max(0, all.length - cap);
  return {
    next: { ...blob, lastId: fresh[fresh.length - 1].id, trades: drop ? all.slice(drop) : all, launchLedger, launchTs, dropped: blob.dropped + drop },
    added: add.length,
  };
}

/** Complete = this index saw the launch and no recorded pad-stream gap falls after it. */
export function tradesComplete(blob: TradesBlob, padGaps: Gap[]): boolean {
  if (blob.launchLedger === null || blob.dropped > 0) return false;
  return !padGaps.some((g) => g.to >= blob.launchLedger!);
}

// ── holders ───────────────────────────────────────────────────────────────────────────────────
export interface HoldersBlob {
  token: string;
  stream: Stream;
  /** Replayed balances, base units as decimal strings; zero balances are removed. */
  balances: Record<string, string>;
  /** Saw the token's one mint (its first event): balances are complete from genesis. */
  fromMint: boolean;
  /** A replay that went negative: history before the stream began is missing. */
  inconsistent: boolean;
}

export const emptyHolders = (token: string): HoldersBlob => ({ token, stream: emptyStream(), balances: {}, fromMint: false, inconsistent: false });

export type TokenMove =
  | { kind: "transfer"; from: string; to: string; amount: bigint }
  | { kind: "mint"; to: string; amount: bigint }
  | { kind: "burn"; from: string; amount: bigint };

/** Apply token events (ids at or below the stream's lastId are skipped). Returns balances only;
 *  the caller advances the stream. */
export function applyMoves(blob: HoldersBlob, moves: { id: string; move: TokenMove }[]): { balances: Record<string, string>; lastId: string; fromMint: boolean; inconsistent: boolean; applied: number } {
  const bal = new Map<string, bigint>(Object.entries(blob.balances).map(([k, v]) => [k, BigInt(v)]));
  let lastId = blob.stream.lastId;
  let fromMint = blob.fromMint;
  let inconsistent = blob.inconsistent;
  let applied = 0;
  const add = (who: string, d: bigint) => bal.set(who, (bal.get(who) ?? 0n) + d);
  const sorted = [...moves].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { id, move } of sorted) {
    if (!idAfter(id, lastId)) continue;
    lastId = id;
    applied++;
    if (move.kind === "mint") {
      add(move.to, move.amount);
      // The launch token mints once, in its constructor, before anything else can happen.
      if (blob.stream.lastId === "" && applied === 1) fromMint = true;
    } else if (move.kind === "burn") add(move.from, -move.amount);
    else {
      add(move.from, -move.amount);
      add(move.to, move.amount);
    }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of bal) {
    if (v < 0n) inconsistent = true;
    if (v !== 0n) out[k] = v.toString();
  }
  return { balances: out, lastId, fromMint, inconsistent, applied };
}

export function holdersPartial(blob: HoldersBlob): boolean {
  return !blob.fromMint || blob.inconsistent || blob.stream.gaps.length > 0;
}

/** Largest replayed balances first (positive only). */
export function topHolders(balances: Record<string, string>, n: number): { address: string; balance: bigint }[] {
  return Object.entries(balances)
    .map(([address, v]) => ({ address, balance: BigInt(v) }))
    .filter((h) => h.balance > 0n)
    .sort((a, b) => (a.balance === b.balance ? (a.address < b.address ? -1 : 1) : a.balance > b.balance ? -1 : 1))
    .slice(0, n);
}
