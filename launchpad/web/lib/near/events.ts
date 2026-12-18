// NEP-297 events of the UniPad NEAR pad, the FastNEAR history fetch and candles. A market logs
// `EVENT_JSON:{"standard":"pad","event":"trade","data":[{...}]}` on every trade with the
// reserves AFTER it (price = v_n / v_t yocto per base unit), so the full chart comes from the
// trade events alone. History: FastNEAR's keyless tx API (POST /v0/account -> hashes newest
// first, POST /v0/transactions <= 20 hashes -> receipts with logs); when it fails the market's
// own `recent_trades` ring (last 32) stands in. Pure apart from fetch.
import type { NearConfig } from "@/lib/chains";
import type { NearTradeRec } from "./padNear";

export interface Nep297Event {
  standard: string;
  version: string;
  event: string;
  data: unknown;
}

/** Every well-formed EVENT_JSON line in `logs` (anything else is skipped). */
export function parseEventLogs(logs: readonly string[] | undefined | null): Nep297Event[] {
  const out: Nep297Event[] = [];
  for (const line of logs ?? []) {
    if (typeof line !== "string" || !line.startsWith("EVENT_JSON:")) continue;
    try {
      const j = JSON.parse(line.slice("EVENT_JSON:".length));
      if (j && typeof j.standard === "string" && typeof j.event === "string") out.push({ standard: j.standard, version: String(j.version ?? ""), event: j.event, data: j.data });
    } catch {
      /* not JSON: not an event */
    }
  }
  return out;
}

export interface NearTrade {
  token: string;
  seq: number;
  tsMs: number;
  trader: string;
  isBuy: boolean;
  /** Buy: net NEAR into the curve (the buyer paid near + fee + premium). Sell: gross NEAR out. */
  near: bigint;
  tokens: bigint;
  fee: bigint;
  premium: bigint;
  vN: bigint;
  vT: bigint;
  soldOut: boolean;
  txHash?: string;
}

const big = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,40}$/.test(v) ? BigInt(v) : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** The `pad` `trade` events of `token` in `logs` (every field checked; a malformed one is dropped). */
export function tradesFromLogs(logs: readonly string[] | undefined | null, token: string, txHash?: string): NearTrade[] {
  const out: NearTrade[] = [];
  for (const ev of parseEventLogs(logs)) {
    if (ev.standard !== "pad" || ev.event !== "trade" || !Array.isArray(ev.data)) continue;
    for (const d of ev.data as Record<string, unknown>[]) {
      if (!d || d.token !== token) continue;
      const seq = int(d.seq), ts = int(d.ts_ms);
      const near = big(d.near), tokens = big(d.tokens), fee = big(d.fee), vN = big(d.v_n), vT = big(d.v_t);
      const premium = d.premium === undefined ? 0n : big(d.premium);
      if (seq === null || ts === null || near === null || tokens === null || fee === null || vN === null || vT === null || premium === null) continue;
      if (typeof d.trader !== "string" || typeof d.is_buy !== "boolean" || vT === 0n) continue;
      out.push({ token, seq, tsMs: ts, trader: d.trader, isBuy: d.is_buy, near, tokens, fee, premium, vN, vT, soldOut: d.sold_out === true, txHash });
    }
  }
  return out;
}

/** The market's recent_trades ring as trades (no premium or tx hash in the ring). */
export function tradesFromRing(token: string, ring: readonly NearTradeRec[]): NearTrade[] {
  return ring.map((r) => ({
    token, seq: r.seq, tsMs: r.ts_ms, trader: r.trader, isBuy: r.is_buy, near: BigInt(r.near), tokens: BigInt(r.tokens),
    fee: BigInt(r.fee), premium: 0n, vN: BigInt(r.v_n), vT: BigInt(r.v_t), soldOut: false,
  }));
}

/** One list by `seq` ascending, the first copy of each seq winning (put the indexer's first). */
export function mergeTrades(...lists: readonly NearTrade[][]): NearTrade[] {
  const by = new Map<number, NearTrade>();
  for (const l of lists) for (const t of l) if (!by.has(t.seq)) by.set(t.seq, t);
  return [...by.values()].sort((a, b) => a.seq - b.seq);
}

/** What the trader paid (buy) or received (sell) in yoctoNEAR. */
export const tradeNearGross = (t: NearTrade) => (t.isBuy ? t.near + t.fee + t.premium : t.near - t.fee);

/** NEAR per whole token after the trade (display only). */
export const tradePrice = (t: Pick<NearTrade, "vN" | "vT">) => Number((t.vN * 10n ** 18n) / t.vT) / 1e36;

// ── FastNEAR history ─────────────────────────────────────────────────────────────────────────

interface FastAccountTx {
  transaction_hash: string;
  tx_block_height: number;
  tx_block_timestamp: string;
  is_success?: boolean;
}

interface FastTx {
  transaction?: { hash?: string };
  receipts?: { execution_outcome?: { outcome?: { logs?: string[]; executor_id?: string } } }[];
}

async function postJson<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal, cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
    return (await r.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

/** The trade events inside one FastNEAR transaction (receipts executed by `token`). */
export function tradesFromFastTx(tx: FastTx, token: string): NearTrade[] {
  const hash = tx.transaction?.hash;
  const out: NearTrade[] = [];
  for (const r of tx.receipts ?? []) {
    const o = r.execution_outcome?.outcome;
    if (o?.executor_id !== token) continue;
    out.push(...tradesFromLogs(o.logs, token, hash));
  }
  return out;
}

export const FASTNEAR_BATCH = 20;

/**
 * Every trade of `token` from FastNEAR, oldest first, up to `maxTxs` transactions (newest kept
 * when there are more). Throws when the indexer cannot be read; the caller falls back to
 * `recent_trades`.
 */
export async function fetchTradeHistory(
  cfg: Pick<NearConfig, "txApi">, token: string,
  opts: { maxTxs?: number; timeoutMs?: number; pages?: number } = {},
): Promise<{ trades: NearTrade[]; complete: boolean }> {
  const maxTxs = opts.maxTxs ?? 400;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const hashes: string[] = [];
  let resume: string | undefined;
  let complete = false;
  for (let page = 0; page < (opts.pages ?? 4) && hashes.length < maxTxs; page++) {
    const j = await postJson<{ account_txs?: FastAccountTx[]; resume_token?: string | number | null }>(
      `${cfg.txApi}/v0/account`, { account_id: token, ...(resume ? { resume_token: resume } : {}) }, timeoutMs,
    );
    const list = Array.isArray(j.account_txs) ? j.account_txs : [];
    for (const t of list) if (t.is_success !== false && typeof t.transaction_hash === "string") hashes.push(t.transaction_hash);
    if (!j.resume_token || list.length === 0) { complete = true; break; }
    resume = String(j.resume_token);
  }
  const wanted = [...new Set(hashes)].slice(0, maxTxs);
  if (wanted.length < hashes.length) complete = false;
  const batches: string[][] = [];
  for (let i = 0; i < wanted.length; i += FASTNEAR_BATCH) batches.push(wanted.slice(i, i + FASTNEAR_BATCH));
  const results = await Promise.all(batches.map((b) => postJson<{ transactions?: FastTx[] }>(`${cfg.txApi}/v0/transactions`, { tx_hashes: b }, timeoutMs)));
  const trades: NearTrade[] = [];
  for (const r of results) for (const tx of r.transactions ?? []) trades.push(...tradesFromFastTx(tx, token));
  return { trades: mergeTrades(trades), complete };
}

// ── Candles ──────────────────────────────────────────────────────────────────────────────────

export interface NearCandle {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // NEAR
}

/** One bar per trade (PriceChart aggregates timeframes itself): open = the previous close (or
 *  `startPrice` for the first), close = the price after the trade; equal times nudged forward. */
export function tradeCandles(trades: readonly NearTrade[], startPrice?: number): NearCandle[] {
  const out: NearCandle[] = [];
  let prev = startPrice;
  let last = 0;
  for (const t of [...trades].sort((a, b) => a.seq - b.seq)) {
    const close = tradePrice(t);
    const open = prev ?? close;
    let time = Math.floor(t.tsMs / 1000);
    if (time <= last) time = last + 1;
    last = time;
    out.push({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: Number(tradeNearGross(t)) / 1e24 });
    prev = close;
  }
  return out;
}

/** OHLCV buckets of `intervalSec`; each bar opens at the previous bar's close (no gaps filled). */
export function bucketCandles(trades: readonly NearTrade[], intervalSec: number, startPrice?: number): NearCandle[] {
  if (!(intervalSec > 0)) throw new Error("interval must be positive");
  const out: NearCandle[] = [];
  let prev = startPrice;
  for (const t of [...trades].sort((a, b) => a.seq - b.seq)) {
    const price = tradePrice(t);
    const bucket = Math.floor(t.tsMs / 1000 / intervalSec) * intervalSec;
    const vol = Number(tradeNearGross(t)) / 1e24;
    const cur = out[out.length - 1];
    if (cur && cur.time === bucket) {
      cur.high = Math.max(cur.high, price);
      cur.low = Math.min(cur.low, price);
      cur.close = price;
      cur.volume += vol;
    } else {
      const open = prev ?? price;
      out.push({ time: bucket, open, high: Math.max(open, price), low: Math.min(open, price), close: price, volume: vol });
    }
    prev = price;
  }
  return out;
}

// ── Wire format (API route <-> page): amounts as decimal strings ─────────────────────────────

export interface NearTradeJson {
  token: string;
  seq: number;
  tsMs: number;
  trader: string;
  isBuy: boolean;
  near: string;
  tokens: string;
  fee: string;
  premium: string;
  vN: string;
  vT: string;
  soldOut: boolean;
  txHash?: string;
}

export const tradeToJson = (t: NearTrade): NearTradeJson => ({
  ...t, near: t.near.toString(), tokens: t.tokens.toString(), fee: t.fee.toString(), premium: t.premium.toString(), vN: t.vN.toString(), vT: t.vT.toString(),
});

/** Back from JSON, every amount checked; a malformed row is dropped (null). */
export function tradeFromJson(j: unknown): NearTrade | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  const n = [o.near, o.tokens, o.fee, o.premium, o.vN, o.vT].map(big);
  if (n.some((x) => x === null) || int(o.seq) === null || int(o.tsMs) === null) return null;
  if (typeof o.token !== "string" || typeof o.trader !== "string" || typeof o.isBuy !== "boolean" || n[5] === 0n) return null;
  return {
    token: o.token, seq: o.seq as number, tsMs: o.tsMs as number, trader: o.trader, isBuy: o.isBuy,
    near: n[0]!, tokens: n[1]!, fee: n[2]!, premium: n[3]!, vN: n[4]!, vT: n[5]!, soldOut: o.soldOut === true,
    txHash: typeof o.txHash === "string" ? o.txHash : undefined,
  };
}
