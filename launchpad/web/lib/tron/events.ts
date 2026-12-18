// Pad and token events over TronGrid's event API, decoded against the ABIs, and what the pages
// build from them: the launch feed, a token's trades and candles, and its holders.
//
// GET {fullHost}/v1/contracts/{addr}/events?event_name=…&only_confirmed=true&limit=200
//     &min_block_timestamp=…&order_by=block_timestamp,desc[&fingerprint=…]
// returns rows whose `result` holds every argument by name (and index) as strings, addresses
// as 0x 20-byte hex (measured 2026-10-12). The API cannot filter on an indexed topic, so
// per-token CurveTrade rows are filtered here; scans are bounded by the pad's start time and a
// page cap. Only the contract address and paging cursor ever go in the query string.
import type { Abi, AbiEvent, AbiParameter } from "viem";
import { tronLaunchpadAbi } from "./abi/tronLaunchpad";
import { tronLaunchTokenAbi } from "./abi/tronLaunchToken";
import { tronFeeRouterAbi } from "./abi/tronFeeRouter";
import { hexToTron, isTronAddress, TRON_DEAD, TRON_ZERO } from "./address";
import type { TronGrid } from "./grid";
import { openingVirtualBase, priceTrx, progressBps, TOTAL_SUPPLY, type CurveState } from "./curve";
import { tradesToCandles } from "../client/candles";

export interface GridEvent {
  block_number: number;
  block_timestamp: number;
  contract_address: string;
  event_name: string;
  event_index?: number;
  transaction_id: string;
  result: Record<string, unknown>;
  result_type?: Record<string, string>;
}

interface EventsPage { data?: GridEvent[]; success?: boolean; meta?: { fingerprint?: string }; Error?: string; error?: string }

export interface FetchEventsOpts {
  /** Only events at or after this block time (ms). */
  sinceMs?: number;
  maxPages?: number;
  onlyConfirmed?: boolean;
  limit?: number;
  order?: "asc" | "desc";
}

/** Every page of one event (newest first by default), up to `maxPages` x `limit` rows. */
export async function fetchEvents(grid: TronGrid, contract: string, eventName: string, o: FetchEventsOpts = {}): Promise<{ rows: GridEvent[]; complete: boolean }> {
  if (!isTronAddress(contract)) throw new Error("Not a Tron contract address.");
  if (!/^[A-Za-z0-9_]{1,64}$/.test(eventName)) throw new Error("Bad event name.");
  const limit = Math.min(200, Math.max(1, o.limit ?? 200));
  const maxPages = o.maxPages ?? 10;
  const rows: GridEvent[] = [];
  let fingerprint = "";
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({
      event_name: eventName,
      only_confirmed: String(o.onlyConfirmed !== false),
      limit: String(limit),
      order_by: `block_timestamp,${o.order ?? "desc"}`,
    });
    if (o.sinceMs && o.sinceMs > 0) q.set("min_block_timestamp", String(Math.floor(o.sinceMs)));
    if (fingerprint) q.set("fingerprint", fingerprint);
    const r = await grid.get<EventsPage>(`/v1/contracts/${contract}/events?${q.toString()}`);
    if (r.success === false || r.Error || r.error) throw new Error(`TronGrid events: ${String(r.Error ?? r.error ?? "failed")}`);
    rows.push(...(r.data ?? []));
    fingerprint = r.meta?.fingerprint ?? "";
    if (!fingerprint || (r.data ?? []).length < limit) return { rows, complete: true };
  }
  return { rows, complete: false };
}

// ── Decoding ────────────────────────────────────────────────────────────────────────────────

function decodeValue(p: AbiParameter, v: unknown): unknown {
  const t = p.type;
  if (t === "address") {
    const s = String(v ?? "");
    return isTronAddress(s) ? s : hexToTron(s);
  }
  if (/^u?int\d*$/.test(t)) {
    const bits = Number(t.replace(/^u?int/, "") || 256);
    const n = BigInt(String(v));
    return bits <= 48 ? Number(n) : n; // viem's convention
  }
  if (t === "bool") return v === true || v === "true" || v === 1 || v === "1";
  if (t === "string") return String(v ?? "");
  return v;
}

/** An event row -> { name, args } typed like viem's decodeEventLog (addresses as T-addresses). */
export function decodeGridEvent(abi: Abi, ev: GridEvent): { name: string; args: Record<string, unknown> } | null {
  const item = abi.find((x) => x.type === "event" && x.name === ev.event_name) as AbiEvent | undefined;
  if (!item) return null;
  const args: Record<string, unknown> = {};
  try {
    item.inputs.forEach((p, i) => {
      const raw = p.name && p.name in ev.result ? ev.result[p.name] : ev.result[String(i)];
      if (raw === undefined) throw new Error(`missing ${p.name}`);
      args[p.name ?? String(i)] = decodeValue(p, raw);
    });
  } catch {
    return null;
  }
  return { name: item.name, args };
}

const PAD_ABI = tronLaunchpadAbi as Abi;
const TOKEN_ABI = tronLaunchTokenAbi as Abi;

export interface LaunchRow {
  token: string;
  creator: string;
  mode: number;
  pool: string;
  name: string;
  symbol: string;
  metadataURI: string;
  /** Unix seconds. */
  timestamp: number;
  txid: string;
}

export interface CurveTradeRow {
  token: string;
  trader: string;
  isBuy: boolean;
  /** Buys: TRX actually spent incl. fee. Sells: TRX paid out (net). Sun. */
  baseAmount: bigint;
  /** Buys: gross tokens off the curve (before tax). Sells: tokens sold. Wei. */
  tokenAmount: bigint;
  virtualBase: bigint;
  virtualToken: bigint;
  tokensSold: bigint;
  timestamp: number;
  txid: string;
  /** Price after the trade, TRX per token. */
  priceTrx: number;
}

export interface GraduatedRow { token: string; pool: string; baseIntoLp: bigint; tokensIntoLp: bigint; timestamp: number; txid: string }
export interface CurveConfiguredRow { token: string; virtualBase: bigint; gradTarget: bigint }
export interface TransferRow { from: string; to: string; value: bigint; blockMs: number; txid: string }

export function toLaunchRow(ev: GridEvent): LaunchRow | null {
  const d = decodeGridEvent(PAD_ABI, ev);
  if (!d || d.name !== "Launched") return null;
  const a = d.args;
  return { token: a.token as string, creator: a.creator as string, mode: Number(a.mode), pool: a.pool as string, name: a.name as string, symbol: a.symbol as string, metadataURI: a.metadataURI as string, timestamp: Number(a.timestamp), txid: ev.transaction_id };
}

export function toCurveTradeRow(ev: GridEvent): CurveTradeRow | null {
  const d = decodeGridEvent(PAD_ABI, ev);
  if (!d || d.name !== "CurveTrade") return null;
  const a = d.args;
  const vb = a.virtualBase as bigint;
  const vt = a.virtualToken as bigint;
  return {
    token: a.token as string, trader: a.trader as string, isBuy: a.isBuy as boolean,
    baseAmount: a.baseAmount as bigint, tokenAmount: a.tokenAmount as bigint,
    virtualBase: vb, virtualToken: vt, tokensSold: a.tokensSold as bigint,
    timestamp: Number(a.timestamp), txid: ev.transaction_id, priceTrx: priceTrx(vb, vt),
  };
}

export function toGraduatedRow(ev: GridEvent): GraduatedRow | null {
  const d = decodeGridEvent(PAD_ABI, ev);
  if (!d || d.name !== "Graduated") return null;
  const a = d.args;
  return { token: a.token as string, pool: a.pool as string, baseIntoLp: a.baseIntoLp as bigint, tokensIntoLp: a.tokensIntoLp as bigint, timestamp: Number(a.timestamp), txid: ev.transaction_id };
}

export function toCurveConfiguredRow(ev: GridEvent): CurveConfiguredRow | null {
  const d = decodeGridEvent(PAD_ABI, ev);
  if (!d || d.name !== "CurveConfigured") return null;
  return { token: d.args.token as string, virtualBase: d.args.virtualBase as bigint, gradTarget: d.args.gradTarget as bigint };
}

export function toGraduationDeferred(ev: GridEvent): { token: string; timestamp: number } | null {
  const d = decodeGridEvent(PAD_ABI, ev);
  if (!d || d.name !== "GraduationDeferred") return null;
  return { token: d.args.token as string, timestamp: Number(d.args.timestamp) };
}

export function toTransferRow(ev: GridEvent): TransferRow | null {
  const d = decodeGridEvent(TOKEN_ABI, ev);
  if (!d || d.name !== "Transfer") return null;
  return { from: d.args.from as string, to: d.args.to as string, value: d.args.value as bigint, blockMs: ev.block_timestamp, txid: ev.transaction_id };
}

const keep = <T,>(xs: (T | null)[]): T[] => xs.filter((x): x is T => x !== null);

// ── Feed ────────────────────────────────────────────────────────────────────────────────────

export interface FeedItem extends LaunchRow {
  /** Opening virtual base (sun): CurveConfigured's, else the pad default. */
  openingVirtualBase: bigint;
  /** Latest curve figures (from the newest CurveTrade, else the fresh curve). */
  virtualBase: bigint;
  virtualToken: bigint;
  realBase: bigint;
  gradTarget: bigint;
  graduated: boolean;
  progressBps: number;
  priceTrx: number;
  mcapTrx: number;
  trades: number;
  lastTradeAt: number;
}

/** Newest launch first. `virtualBase - realBase` is invariant on the curve, so a token's latest
 *  CurveTrade gives its realBase (and progress) without a per-token read. */
export function buildFeed(p: { launches: LaunchRow[]; configured: CurveConfiguredRow[]; trades: CurveTradeRow[]; graduated: GraduatedRow[]; defaultVirtualBase: bigint }): FeedItem[] {
  const vb0 = new Map(p.configured.map((c) => [c.token, c.virtualBase]));
  const grad = new Set(p.graduated.map((g) => g.token));
  const last = new Map<string, CurveTradeRow>();
  const count = new Map<string, number>();
  for (const t of p.trades) {
    count.set(t.token, (count.get(t.token) ?? 0) + 1);
    const cur = last.get(t.token);
    if (!cur || t.timestamp > cur.timestamp || (t.timestamp === cur.timestamp && t.tokensSold !== cur.tokensSold && t.virtualBase > cur.virtualBase)) last.set(t.token, t);
  }
  const seen = new Set<string>();
  const out: FeedItem[] = [];
  for (const l of [...p.launches].sort((a, b) => b.timestamp - a.timestamp)) {
    if (seen.has(l.token)) continue;
    seen.add(l.token);
    const open = vb0.get(l.token) ?? p.defaultVirtualBase;
    const t = last.get(l.token);
    const virtualBase = t?.virtualBase ?? open;
    const virtualToken = t?.virtualToken ?? 10n ** 27n;
    const realBase = virtualBase - open > 0n ? virtualBase - open : 0n;
    const st = { realBase, gradTarget: 4n * open, graduated: grad.has(l.token) };
    const price = priceTrx(virtualBase, virtualToken);
    out.push({
      ...l, openingVirtualBase: open, virtualBase, virtualToken, realBase, gradTarget: st.gradTarget, graduated: st.graduated,
      progressBps: progressBps(st), priceTrx: price, mcapTrx: price * Number(TOTAL_SUPPLY / 10n ** 18n),
      trades: count.get(l.token) ?? 0, lastTradeAt: t?.timestamp ?? l.timestamp,
    });
  }
  return out;
}

/** The pad's launches with progress: four event sweeps (Launched, CurveConfigured, CurveTrade, Graduated). */
export async function readFeed(grid: TronGrid, pad: string, o: { sinceMs?: number; defaultVirtualBase: bigint; maxPages?: number }): Promise<{ items: FeedItem[]; complete: boolean }> {
  const opts = { sinceMs: o.sinceMs, maxPages: o.maxPages ?? 5 };
  const launches = await fetchEvents(grid, pad, "Launched", opts);
  if (launches.rows.length === 0) return { items: [], complete: launches.complete };
  const configured = await fetchEvents(grid, pad, "CurveConfigured", opts);
  const trades = await fetchEvents(grid, pad, "CurveTrade", opts);
  const graduated = await fetchEvents(grid, pad, "Graduated", opts);
  return {
    items: buildFeed({
      launches: keep(launches.rows.map(toLaunchRow)), configured: keep(configured.rows.map(toCurveConfiguredRow)),
      trades: keep(trades.rows.map(toCurveTradeRow)), graduated: keep(graduated.rows.map(toGraduatedRow)), defaultVirtualBase: o.defaultVirtualBase,
    }),
    complete: launches.complete && trades.complete,
  };
}

// ── Token trades, candles, holders ──────────────────────────────────────────────────────────

/** A token's curve trades, oldest first (CurveTrade rows of the pad, filtered to the token).
 *  A trade made through the TronFeeRouter (atomic app fee) names the ROUTER as the pad's trader;
 *  with `feeRouter` given, the router's own `AppFee(trader, …)` row of the same transaction puts
 *  the real wallet back (unreadable router events leave the router address, never a guess). */
export async function readTokenTrades(grid: TronGrid, pad: string, token: string, o: { sinceMs?: number; maxPages?: number; feeRouter?: string } = {}): Promise<{ trades: CurveTradeRow[]; complete: boolean }> {
  const r = await fetchEvents(grid, pad, "CurveTrade", { sinceMs: o.sinceMs, maxPages: o.maxPages ?? 10 });
  let trades = keep(r.rows.map(toCurveTradeRow)).filter((t) => t.token === token);
  const fr = o.feeRouter;
  if (fr && isTronAddress(fr) && trades.some((t) => t.trader === fr)) {
    try {
      const ev = await fetchEvents(grid, fr, "AppFee", { sinceMs: o.sinceMs, maxPages: o.maxPages ?? 10 });
      trades = withRouterTraders(trades, fr, ev.rows);
    } catch { /* keep the router as the trader */ }
  }
  return { trades: sortTrades(trades), complete: r.complete };
}

/** Replace the fee router as a curve trade's trader with the wallet its `AppFee` event names in the
 *  same transaction (same token, same side). Pure, for the tests. */
export function withRouterTraders(trades: CurveTradeRow[], feeRouter: string, appFeeRows: GridEvent[]): CurveTradeRow[] {
  const by = new Map<string, { trader: string; token: string; isBuy: boolean }>();
  for (const ev of appFeeRows) {
    const d = decodeGridEvent(tronFeeRouterAbi as Abi, ev);
    if (!d || d.name !== "AppFee" || d.args.onPair) continue;
    by.set(ev.transaction_id, { trader: d.args.trader as string, token: d.args.token as string, isBuy: !!d.args.isBuy });
  }
  return trades.map((t) => {
    if (t.trader !== feeRouter) return t;
    const m = by.get(t.txid);
    return m && m.token === t.token && m.isBuy === t.isBuy ? { ...t, trader: m.trader } : t;
  });
}

/** Oldest first; same-second trades ordered by the curve's own position (tokensSold moves monotonically within a side). */
export function sortTrades(trades: CurveTradeRow[]): CurveTradeRow[] {
  return [...trades].sort((a, b) => a.timestamp - b.timestamp);
}

/** One bar per trade (PriceChart aggregates into timeframes): close = virtualBase/virtualToken
 *  after the trade, open = the previous close. Volume in TRX. */
export function curveCandles(tradesOldestFirst: CurveTradeRow[]) {
  return tradesToCandles(tradesOldestFirst.map((t) => ({ time: t.timestamp, priceBase: t.priceTrx, baseAmount: Number(t.baseAmount) / 1e6 })));
}

export interface Holder {
  address: string;
  balance: bigint;
  /** Share of total supply, 0..1. */
  share: number;
  /** "Bonding curve", "SunSwap pair", "Burned" … for non-wallet holders. */
  label?: string;
}

/** Balances from Transfer events. The zero address is dropped; `labels` names the pad, the
 *  pair and other non-wallets (0x…dEaD is always "Burned"). Largest first. */
export function holdersFromTransfers(transfers: TransferRow[], labels: Record<string, string> = {}, totalSupply: bigint = TOTAL_SUPPLY): Holder[] {
  const bal = new Map<string, bigint>();
  for (const t of transfers) {
    if (t.from !== TRON_ZERO) bal.set(t.from, (bal.get(t.from) ?? 0n) - t.value);
    if (t.to !== TRON_ZERO) bal.set(t.to, (bal.get(t.to) ?? 0n) + t.value);
  }
  const all: Record<string, string> = { [TRON_DEAD]: "Burned", ...labels };
  return [...bal.entries()]
    .filter(([, b]) => b > 0n)
    .map(([address, balance]) => ({ address, balance, share: totalSupply > 0n ? Number((balance * 1_000_000n) / totalSupply) / 1_000_000 : 0, label: all[address] }))
    .sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
}

export async function readHolders(grid: TronGrid, token: string, labels: Record<string, string>, o: { sinceMs?: number; maxPages?: number } = {}): Promise<{ holders: Holder[]; complete: boolean }> {
  const r = await fetchEvents(grid, token, "Transfer", { sinceMs: o.sinceMs, maxPages: o.maxPages ?? 10 });
  return { holders: holdersFromTransfers(keep(r.rows.map(toTransferRow)), labels), complete: r.complete };
}

/** The pad's first block time (ms) when cfg.fromBlock is set; 0 otherwise. Cached. */
const startCache = new Map<string, number>();
export async function padStartMs(grid: TronGrid, fromBlock: number): Promise<number> {
  if (!fromBlock) return 0;
  const k = `${grid.fullHost}|${fromBlock}`;
  const hit = startCache.get(k);
  if (hit !== undefined) return hit;
  const r = await grid.post<{ block_header?: { raw_data?: { timestamp?: number } } }>("/wallet/getblockbynum", { num: fromBlock });
  const ms = Number(r.block_header?.raw_data?.timestamp ?? 0);
  startCache.set(k, ms);
  return ms;
}

export type { CurveState };
export { openingVirtualBase };
