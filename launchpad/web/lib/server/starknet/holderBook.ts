import "server-only";
// THE BUNDLE DESK'S HOLDER BOOK (owner 2026-12-12: "make sure you scan all the holders ... show me their pnl, holding
// time, money invested, entry"). Every holder of a Starknet token from the same Transfer scan the terminal runs
// (lib/server/starknet/tokens.ts scanHolders: incremental, its state shared with the terminal's own scan, so a refresh
// reads only the blocks since), each wallet's figures from the token's WHOLE stored tape (the trade store through
// snStoredBook: one row per swap, lib/tapeLegs.ts oneRowPerSwap). Built once per token and kept CACHE_MS for every
// viewer; one build per token at a time; the scan waits at most SCAN_WAIT_MS (past it the last list, or the terminal's
// stored top holders, marked partial). No per-request chain scan.
import { LruMap } from "@/lib/lruMap";
import { canonical } from "@/lib/devWallets";
import { EKUBO, LP_LOCK_ADDRESS, STRK } from "@/lib/starknet/constants";
import v2 from "@/lib/starknet/v2.json";
import curvePad from "@/lib/starknet/curvePad.json";
import { exitedRows, holderRows, walletBooks, type BookTrade, type HolderRow, type TimelineTrade } from "@/lib/starknet/holderPnl";
import { PLATFORM_WALLETS } from "@/lib/starknet/ourWallets";
import { getLaunch } from "./launches";
import { scanHolders } from "./tokens";
import { externalTokens } from "./external";
import { tokenFirstBlock } from "./market";
import { snStoredBook } from "../tradeIndexer";
import { storeReady, streamId, streamVersion } from "../tradeStore";
import { feltHex } from "@/lib/terminalGt";
import { INTERMEDIARIES, isIntermediary } from "@/lib/starknet/realTrader";
import { realTradersResolved } from "./traderFix";
import { pumpTags } from "./pumpAccounts";

export const HOLDER_BOOK_CACHE_MS = 180_000;
const SCAN_WAIT_MS = 10_000;
/** rows sent at most (largest first); `count` is always the full count */
export const HOLDER_BOOK_MAX_ROWS = 5_000;

export interface HolderBook {
  token: string;
  status: "ok" | "partial" | "unavailable";
  /** every holder with a balance (pools included) */
  count: number;
  /** past investors: wallets the tape saw trade that hold none now (rows with `exited: true`, after the holders) */
  exited: { count: number; truncated: boolean; exact: boolean };
  rows: HolderRow[];
  /** fewer rows than holders (HOLDER_BOOK_MAX_ROWS) */
  truncatedRows: boolean;
  /** the trades the figures come from: all of them since launch ("full"), or since `since` */
  coverage: { scope: "full" | "since" | "none"; trades: number; since: number | null };
  /** why it is partial, in words */
  note?: string;
  supply: number;
  launchAt: number | null;
  /** pump.fun Starknet accounts holding now (rows tagged `pumpFun`) */
  pumpFun?: { holders: number };
  /** ms to build (holders, trades, rows) */
  ms: { scan: number; trades: number; rows: number };
  at: number;
}

const hex = (a: string) => canonical(a);
/** STARKPad's own contracts and wallets: tagged, out of the stats ("Hide pools / contracts", "Hide our wallets"). */
function knownAddresses(token: string, launch: { locker?: string } | null) {
  const pools = new Map<string, string>([[hex(EKUBO.core), "Ekubo pools"]]);
  const contracts = new Map<string, string>([
    [hex(LP_LOCK_ADDRESS), "LP lock"], [hex(EKUBO.positions), "Ekubo positions"], [hex(EKUBO.router), "Ekubo router"],
    [hex(v2.locker), "Locker"], [hex(v2.lockerV5), "Locker"], [hex(v2.feeLocker), "Fee locker"], [hex(v2.vault), "Vault"],
    [hex(v2.taxPool), "Tax pool"], [hex(v2.taxPoolV5), "Tax pool"], [hex(v2.avnuExchange), "AVNU router"], [hex(curvePad.pad), "Curve pad"],
    [hex(token), "Token contract"], ["0x0", "Burn"],
  ]);
  if (launch?.locker) contracts.set(hex(launch.locker), "Locker");
  // relayers, routers, solvers and pools a swap passes through: tagged, never a wallet (lib/starknet/realTrader.ts)
  for (const [a, n] of INTERMEDIARIES) if (!pools.has(hex(a)) && !contracts.has(hex(a))) contracts.set(hex(a), n);
  const platform = new Set(PLATFORM_WALLETS);
  return { pools, contracts, platform };
}

const STRK_HEX = hex(STRK.address);
/** The STRK side of a trade: its pool id names the quote pair ("0xa:0xb:fee:..."); a pool-less row is the launch's quote. */
function quoteStrkOf(t: { pool?: string; quoteAmount: number }, launchQuoteIsStrk: boolean): number | null {
  if (t.pool) return t.pool.split(":").slice(0, 2).map(hex).includes(STRK_HEX) ? t.quoteAmount : null;
  return launchQuoteIsStrk ? t.quoteAmount : null;
}

const cache = new LruMap<string, { at: number; v: HolderBook }>(200);
const flight = new Map<string, Promise<HolderBook>>();
type Scan = Awaited<ReturnType<typeof scanHolders>>;
const lastScan = new LruMap<string, Scan>(200);

/** The holder book of a Starknet token, cached per token for HOLDER_BOOK_CACHE_MS (a partial one for 20 s). */
export async function holderBook(tokenIn: string): Promise<HolderBook> {
  const token = hex(tokenIn);
  const hit = cache.get(token);
  if (hit && Date.now() - hit.at < (hit.v.status === "ok" ? HOLDER_BOOK_CACHE_MS : 20_000)) return hit.v;
  let job = flight.get(token);
  if (!job) {
    job = build(token)
      .then((v) => { cache.set(token, { at: Date.now(), v }); return v; })
      .finally(() => flight.delete(token));
    flight.set(token, job);
  }
  return job;
}

async function build(token: string): Promise<HolderBook> {
  const t0 = Date.now();
  const launch = await getLaunch(token).catch(() => null);
  // where the token's transfers start: its launch block, another pad's launch time, else unknown (no scan)
  let fromBlock: number | null = launch ? launch.block : null;
  if (fromBlock === null) {
    const ext = await Promise.race([externalTokens().then((l) => l.find((x) => hex(x.token) === token) ?? null).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 2500))]);
    if (ext) fromBlock = await tokenFirstBlock(token, ext.createdAt).catch(() => null);
  }
  const stored = snStoredBook(token);
  const snap = stored.snap;
  const decimals = launch ? 18 : snap?.info?.decimals ?? 18;
  const supply = launch ? Number(BigInt(launch.supply) / 10n ** 12n) / 1e6 : snap?.info?.totalSupply ?? 0;
  const launchAt = launch ? Math.floor(launch.createdAt / 1000) : null;
  const notes: string[] = [];

  // ── every holder (exact raw balances) ──
  let scan: Scan | null = null, scanComplete = false;
  if (fromBlock !== null) {
    const run = scanHolders(launch?.token ?? token, fromBlock, 20_000, Infinity).then((s) => (lastScan.set(token, s), s)).catch(() => null);
    scan = await Promise.race([run, new Promise<null>((r) => setTimeout(() => r(null), SCAN_WAIT_MS))]);
    scanComplete = !!scan?.complete;
    if (!scan) { scan = lastScan.get(token) ?? null; notes.push(scan ? "holder list from the last scan" : "holder scan still running"); }
    else if (!scan.complete) notes.push("holder scan still reading transfers");
  } else notes.push("no launch block known: holder list from the terminal's top holders");
  const toWhole = (raw: string) => { const b = BigInt(raw); const d = 10n ** BigInt(Math.max(0, decimals - 6)); return Number(b / d) / 10 ** Math.min(6, decimals); };
  let holders: { address: string; balance: number }[] = scan
    ? scan.holders.map((h) => ({ address: h.address, balance: toWhole(h.raw) }))
    : (snap?.holders?.status === "ok" && supply > 0 ? snap.holders.top.map((h) => ({ address: h.address, balance: (h.pct / 100) * supply })) : []);
  const count = scan ? scan.count : snap?.holders?.count ?? holders.length;
  const ms = { scan: Date.now() - t0, trades: 0, rows: 0 };

  // ── every stored trade since launch ──
  const t1 = Date.now();
  // (real wallets only: rows stored with a relayer / router as the trader re-attributed from their receipts; a row whose
  // end wallet can't be read yet stays on the tape but out of every wallet's figures. lib/server/starknet/traderFix.ts)
  const trades = await realTradersResolved(token, stored.trades);
  const oldest = trades.length ? trades[0].time : null;
  const full = !!launchAt && oldest !== null && oldest <= launchAt + 600 && !stored.truncated;
  if (!stored.ready) notes.push("trade store not ready");
  else if (!full && trades.length) notes.push("trades stored since " + new Date(oldest! * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC");
  const quoteIsStrk = launch ? hex(launch.quote) === STRK_HEX : false;
  const bookTrades: BookTrade[] = trades.filter((x) => !isIntermediary(x.trader)).map((x) => ({ time: x.time, side: x.side, tokenAmount: x.tokenAmount, valueUsd: x.valueUsd, trader: x.trader, quoteStrk: quoteStrkOf(x, quoteIsStrk) }));
  const allocations = new Map<string, number>();
  for (const a of launch?.allocations ?? []) if (a.to && a.pct > 0 && supply > 0) allocations.set(hex(a.to), (allocations.get(hex(a.to)) ?? 0) + (a.pct / 100) * supply);
  const start = new Map<string, { tokens: number; at: number }>();
  if (launchAt) for (const [k, v] of allocations) start.set(k, { tokens: v, at: launchAt });
  const books = walletBooks(bookTrades, hex, start);
  ms.trades = Date.now() - t1;

  const t2 = Date.now();
  const truncatedRows = holders.length > HOLDER_BOOK_MAX_ROWS;
  const allHolders = holders;
  if (truncatedRows) holders = holders.slice(0, HOLDER_BOOK_MAX_ROWS);
  const known = knownAddresses(token, launch);
  const rowOpts = { supply, key: hex, allocations, launchAt: launchAt ?? undefined, pools: known.pools, contracts: known.contracts, platform: known.platform, slack: (scan ? 0.01 : 0.02) + (2 * (launch?.taxBps ?? 0)) / 10_000 };
  // (slack: a balance a little over its buys is the trade tax's rounding (a buy's tokens net of a 1% tax read 1-2.3% off
  // on STARKPerps), not a transfer: 1% plus twice the launch's tax)
  const rows = holderRows(holders, books, rowOpts);
  // past investors from the same books (no chain read): exact when the holder list is the complete scan; else only the
  // wallets whose own trades net to zero (a wallet past the scan's head may still hold)
  const exactExit = !!scan && scanComplete;
  const ex = exitedRows(allHolders, books, { ...rowOpts, exact: exactExit, max: HOLDER_BOOK_MAX_ROWS });
  rows.push(...ex.rows);
  // pump.fun Starknet accounts (lib/server/starknet/pumpAccounts.ts): class hash read once per account, or a pump.fun
  // trade of this token; pump.fun's public profile beside it. Fail-soft: no tag is ever a reason to fail the book.
  const pump = await pumpTags(rows.filter((r) => r.kind === "wallet").map((r) => r.address), trades as readonly { trader?: string | null; via?: string }[], hex, { token, fromBlock }).catch(() => new Map());
  let pumpCount = 0;
  for (const r of rows) { const t = r.kind === "wallet" ? pump.get(hex(r.address)) : undefined; if (t) { r.pumpFun = t; if (!r.exited) pumpCount++; } }
  ms.rows = Date.now() - t2;

  const ok = !!scan && scanComplete && full;
  return {
    token, status: holders.length ? (ok ? "ok" : "partial") : "unavailable", count, exited: { count: ex.count, truncated: ex.truncated, exact: exactExit }, rows, truncatedRows,
    coverage: { scope: full ? "full" : trades.length ? "since" : "none", trades: trades.length, since: oldest },
    ...(notes.length ? { note: notes.join("; ") } : {}),
    supply, launchAt, ms, pumpFun: { holders: pumpCount }, at: Date.now(),
  };
}

export interface HolderTimeline {
  token: string; wallet: string;
  trades: TimelineTrade[];
  /** tokens it held before its first trade (its launch allocation) */
  start: number;
  /** the stored tape covers the whole history since launch */
  full: boolean;
}
/** One wallet's trades of a token from the same stored tape as the Holder book (no chain read), for its timeline
 *  (re-entries, owner 2026-12-12: "history of those who sold and bought again"). */
export async function holderTimeline(tokenIn: string, walletIn: string): Promise<HolderTimeline> {
  const token = hex(tokenIn), wallet = hex(walletIn);
  // (one build per wallet + token until the token's stored tape changes: the token page's position row asks on connect
  // and again when the wallet's balance moves, never on a poll; owner 2026-12-14 "pnl for that token if am a holder")
  const ver = storeReady() ? streamVersion(streamId("term", "starknet", feltHex(token))) : -1;
  const key = `${token}|${wallet}`;
  const hit = timelineMemo.get(key);
  if (hit && hit.ver === ver && ver >= 0 && Date.now() - hit.at < TIMELINE_MAX_MS) return hit.v;
  const v = await buildTimeline(token, wallet);
  timelineMemo.set(key, { ver, at: Date.now(), v });
  return v;
}
const TIMELINE_MAX_MS = 600_000;
const timelineMemo = new LruMap<string, { ver: number; at: number; v: HolderTimeline }>(4_000);
async function buildTimeline(token: string, wallet: string): Promise<HolderTimeline> {
  const stored = snStoredBook(token);
  const launch = await getLaunch(token).catch(() => null);
  const supply = launch ? Number(BigInt(launch.supply) / 10n ** 12n) / 1e6 : 0;
  let start = 0;
  for (const a of launch?.allocations ?? []) if (a.to && hex(a.to) === wallet && a.pct > 0 && supply > 0) start += (a.pct / 100) * supply;
  const trades: TimelineTrade[] = (await realTradersResolved(token, stored.trades))
    .filter((x) => x.trader && hex(x.trader) === wallet)
    .map((x) => ({ time: x.time, side: x.side, tokenAmount: x.tokenAmount, valueUsd: Number.isFinite(x.valueUsd) && x.valueUsd > 0 ? x.valueUsd : null, txHash: x.txHash }));
  const launchAt = launch ? Math.floor(launch.createdAt / 1000) : null;
  const oldest = stored.trades.length ? stored.trades[0].time : null;
  return { token, wallet, trades, start, full: !!launchAt && oldest !== null && oldest <= launchAt + 600 && !stored.truncated };
}
