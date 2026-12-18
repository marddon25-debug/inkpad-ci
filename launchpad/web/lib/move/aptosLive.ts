/** APTOS LIVE READS (pure; node tests import it): what the browser needs to show a market's trades
 * and holders within about a second of each transaction, without waiting for the server's tape.
 *
 *  - The Market resource lives at the token address and carries a `trades` counter: one REST
 *    resource read (no VM execution, ~0.35 s) says whether anything traded since the last read.
 *  - When the counter moves, the newest transaction versions come from the indexer (one small
 *    query) and each transaction's own Trade events from the node: exact rows, the same ones the
 *    server tape will show (lib/move/moveTrades.ts maps them), so the page's rows are replaced in
 *    place, never duplicated.
 *  - A trade this page sends is drawn at BROADCAST from its quote (average fill price), replaced by
 *    the committed transaction's exact rows a moment later, and taken back if it reverts.
 */
import { aptosAddress, aptosTypeTag, type AptosCommitted, type AptosLaunchpadConfig, type AptosTradeRow } from "./aptosLaunchpad";
import { aptosTradeToTrade, type MoveTrade } from "./moveTrades";

/** What changes on a trade, from the Market resource (u64 as bigint). */
export interface AptosMarketState {
  trades: bigint;
  vN: bigint; vT: bigint;
  graduated: boolean;
  poolNative: bigint; poolTokens: bigint;
  creator: string;
}

const big = (v: unknown) => { try { return BigInt(String(v ?? "0")); } catch { return 0n; } };

/** The resource's `data` object, or null when it is not a Market. */
export function aptosMarketState(data: unknown): AptosMarketState | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.v_n === undefined || d.v_t === undefined || d.trades === undefined) return null;
  return {
    trades: big(d.trades), vN: big(d.v_n), vT: big(d.v_t), graduated: d.graduated === true,
    poolNative: big(d.pool_native), poolTokens: big(d.pool_tokens), creator: aptosAddress(String(d.creator ?? "0x0")),
  };
}

/** Native per whole token right now (the pool's reserves once graduated); 0 when unknown. */
export function aptosSpot(s: AptosMarketState, decimals: number, nativeDecimals: number): number {
  const [n, t] = s.graduated ? [s.poolNative, s.poolTokens] : [s.vN, s.vT];
  return n > 0n && t > 0n ? (Number(n) / 10 ** nativeDecimals) / (Number(t) / 10 ** decimals) : 0;
}

/** `market` resource path for a token under this module. */
export const aptosMarketResource = (cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, token: string) =>
  `/accounts/${aptosAddress(token)}/resource/${aptosAddress(cfg.moduleAddress)}::${cfg.module}::Market`;

type TxBody = { success?: boolean; hash?: string; version?: string; timestamp?: string; events?: { type?: string; data?: Record<string, unknown> }[] };

/** The token's Trade rows inside one transaction body (REST /transactions/by_version or
 *  by_hash), exactly as lib/move/aptosLaunchpad.ts `aptosTrades` reads them. */
export function aptosTradeRowsFromTx(cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, token: string, tx: TxBody): AptosTradeRow[] {
  if (!tx?.success) return [];
  const addr = aptosAddress(token);
  const tradeType = `${aptosAddress(cfg.moduleAddress)}::${cfg.module}::Trade`;
  const rows: AptosTradeRow[] = [];
  for (const e of tx.events ?? []) {
    const d = e.data ?? {};
    if (typeof e.type !== "string" || aptosTypeTag(e.type) !== tradeType || typeof d.token !== "string" || aptosAddress(d.token) !== addr) continue;
    rows.push({
      version: String(tx.version ?? ""), hash: String(tx.hash ?? ""), timeMs: Math.floor(Number(tx.timestamp ?? 0) / 1000),
      trader: aptosAddress(String(d.trader ?? "")), isBuy: d.is_buy === true,
      nativeAmount: big(d.native_amount), tokenAmount: big(d.token_amount), fee: big(d.fee),
      vN: big(d.v_n), vT: big(d.v_t), phase: Number(d.phase ?? 0),
      ...(d.premium !== undefined ? { premium: big(d.premium) } : {}),
    });
  }
  return rows;
}

/** Wallets that received tokens bought by someone else in this transaction (BundleBuy legs:
 *  launch bundles and bundle_buy), each with the payer: shown as BUNDLE next to the payer. */
export function aptosBundleRecipients(cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, token: string, tx: TxBody): { payer: string; recipient: string }[] {
  if (!tx?.success) return [];
  const addr = aptosAddress(token);
  const type = `${aptosAddress(cfg.moduleAddress)}::${cfg.module}::BundleBuy`;
  return (tx.events ?? []).flatMap((e) => {
    const d = e.data ?? {};
    if (typeof e.type !== "string" || aptosTypeTag(e.type) !== type || typeof d.token !== "string" || aptosAddress(d.token) !== addr) return [];
    return [{ payer: aptosAddress(String(d.payer ?? "")), recipient: aptosAddress(String(d.recipient ?? "")) }];
  });
}

/** The committed transaction's rows in the page's Trade shape (its events carry the same fields). */
export function aptosCommittedTrades(cfg: AptosLaunchpadConfig, token: string, tx: AptosCommitted & { timestamp?: string }, nowMs = Date.now()): MoveTrade[] {
  return aptosTradeRowsFromTx(cfg, token, { success: true, hash: tx.hash, version: tx.version, timestamp: tx.timestamp ?? String(nowMs * 1000), events: tx.events })
    .flatMap((r) => aptosTradeToTrade(r, cfg.decimals, cfg.nativeDecimals) ?? []);
}

/** A row drawn the moment a trade is broadcast, from its quote: `native` is what the buyer pays
 *  (fee included) or the seller receives; the price is the average fill until the exact row lands. */
export function aptosPendingTrade(p: { side: "buy" | "sell"; native: bigint; tokens: bigint; trader: string; hash: string; decimals: number; nativeDecimals: number; graduated: boolean; nowMs?: number }): MoveTrade | null {
  if (p.tokens <= 0n || p.native <= 0n) return null;
  const base = Number(p.native) / 10 ** p.nativeDecimals;
  const tokens = Number(p.tokens) / 10 ** p.decimals;
  return {
    time: Math.floor((p.nowMs ?? Date.now()) / 1000), side: p.side, priceBase: base / tokens, baseAmount: base, tokenAmount: tokens,
    trader: aptosAddress(p.trader), txHash: p.hash, venue: p.graduated ? "pool" : "curve",
  };
}

/** Transaction versions that touched the token after `after` (newest first, at most `limit`). */
export async function aptosVersionsAfter(indexerUrl: string, token: string, after: bigint, fetchImpl: typeof fetch = fetch, limit = 25): Promise<string[]> {
  const r = await fetchImpl(indexerUrl, {
    method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(6000),
    body: JSON.stringify({
      query: "query($a:String!,$v:bigint!,$n:Int!){account_transactions(where:{account_address:{_eq:$a},transaction_version:{_gt:$v}},order_by:{transaction_version:desc},limit:$n){transaction_version}}",
      variables: { a: aptosAddress(token), v: after.toString(), n: limit },
    }),
  });
  const j = await r.json().catch(() => null);
  const rows = j?.data?.account_transactions;
  if (!r.ok || !Array.isArray(rows)) throw Object.assign(new Error("indexer read failed"), { status: r.status });
  return rows.map((x: { transaction_version: string | number }) => String(x.transaction_version));
}
