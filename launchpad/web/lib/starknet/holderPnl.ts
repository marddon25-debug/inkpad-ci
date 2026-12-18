// Per-holder P&L and hold time for the bundle desk's Holders panel (owner 2026-12-12), computed in the browser from the
// trades the desk's chart already loaded (the terminal's tape: receipt-backed fills only). No server read of its own.
// Average-cost basis: a buy adds its tokens at what it paid (USD at the time); a sell realizes what it actually received
// minus the average cost of the tokens it sold. Tokens a wallet holds or sells beyond what it bought in these trades came
// some other way (airdrop, transfer, or a buy older than the loaded history): their cost is unknown, never guessed.
// Pure: no imports, so node --test reads it directly (scripts/starknet-desk-holders.test.mjs). The holder book below.

export interface PnlTrade { time: number; side: "buy" | "sell"; tokenAmount: number; valueUsd: number; trader: string }

/** One wallet's running book over the trades, oldest first. */
export interface PnlBook {
  bought: number;
  sold: number;
  /** tokens still held out of those bought here, and what they cost (USD) */
  basisTokens: number;
  basisUsd: number;
  realizedUsd: number;
  /** a sell of tokens this history never saw bought (their cost is unknown, so realized is unknown) */
  uncoveredSell: boolean;
  /** a trade with no known USD value */
  unknownValue: boolean;
  /** unix seconds of the first buy in these trades; null = none */
  firstBuy: number | null;
  trades: number;
}

const EPS = 1e-9;

/** Every trader's book, keyed by `key(trader)` (pass the canonical address form). Trades in any order. */
export function pnlBooks(trades: readonly PnlTrade[], key: (a: string) => string): Map<string, PnlBook> {
  const out = new Map<string, PnlBook>();
  const sorted = [...trades].sort((a, b) => a.time - b.time);
  for (const t of sorted) {
    const k = t.trader ? key(t.trader) : "";
    const q = Number(t.tokenAmount);
    if (!k || !(q > 0)) continue;
    const v = Number(t.valueUsd);
    let b = out.get(k);
    if (!b) { b = { bought: 0, sold: 0, basisTokens: 0, basisUsd: 0, realizedUsd: 0, uncoveredSell: false, unknownValue: false, firstBuy: null, trades: 0 }; out.set(k, b); }
    b.trades++;
    if (!(v > 0) || !Number.isFinite(v)) b.unknownValue = true;
    const val = v > 0 && Number.isFinite(v) ? v : 0;
    if (t.side === "buy") {
      b.bought += q;
      b.basisTokens += q;
      b.basisUsd += val;
      if (b.firstBuy === null) b.firstBuy = t.time;
    } else {
      b.sold += q;
      const covered = Math.min(q, b.basisTokens);
      const avg = b.basisTokens > EPS ? b.basisUsd / b.basisTokens : 0;
      b.realizedUsd += val * (covered / q) - avg * covered;
      b.basisUsd -= avg * covered;
      b.basisTokens -= covered;
      if (b.basisTokens < EPS) { b.basisTokens = 0; b.basisUsd = 0; }
      if (q - covered > q * 1e-6) b.uncoveredSell = true;
    }
  }
  return out;
}

export interface HolderFigures {
  /** cost (USD) of the tokens held that were bought in these trades; null = unknown */
  costUsd: number | null;
  realizedUsd: number | null;
  unrealizedUsd: number | null;
  totalUsd: number | null;
  /** holds (or sold) tokens it did not buy in these trades: an airdrop or transfer (or a buy older than the history) */
  received: boolean;
  /** the cost and unrealized figures cover only the bought part of a larger balance */
  partialBasis: boolean;
  /** unix seconds the hold started (first buy here); null = unknown */
  since: number | null;
  /** "3h 12m", "sold" after a full exit, "-" when unknown */
  held: string;
}

/** A holder's figures from its book (undefined = no trade in the history), its balance (whole tokens) and the price now. */
export function holderFigures(book: PnlBook | undefined, balance: number, priceUsd: number, nowSec: number): HolderFigures {
  const bal = balance > 0 ? balance : 0;
  if (!book) {
    return { costUsd: null, realizedUsd: null, unrealizedUsd: null, totalUsd: null, received: bal > 0, partialBasis: false, since: null, held: bal > 0 ? "-" : "sold" };
  }
  // 2% slack: the holder list gives a balance as a share of supply, rounded
  const received = book.uncoveredSell || bal + book.sold > book.bought * 1.02 + EPS;
  const heldKnown = Math.min(bal, book.basisTokens);
  const costUsd = book.unknownValue || book.basisTokens <= EPS || heldKnown <= EPS ? null : book.basisUsd * (heldKnown / book.basisTokens);
  const unrealizedUsd = costUsd !== null && priceUsd > 0 ? heldKnown * priceUsd - costUsd : null;
  const realizedUsd = book.unknownValue || book.uncoveredSell ? null : book.realizedUsd;
  const totalUsd = realizedUsd !== null && (unrealizedUsd !== null || bal <= EPS) ? realizedUsd + (unrealizedUsd ?? 0) : null;
  const since = book.firstBuy;
  return {
    costUsd, realizedUsd, unrealizedUsd, totalUsd, received,
    partialBasis: received && costUsd !== null && bal > heldKnown * 1.02,
    since,
    held: bal <= EPS ? "sold" : since === null ? "-" : holdText(nowSec - since),
  };
}

/** "3h 12m", "2d 4h", "12m", "<1m"; "-" for an unknown or negative span. */
export function holdText(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "-";
  const m = Math.floor(sec / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m % 60}m`;
  return m > 0 ? `${m}m` : "<1m";
}

// ── THE HOLDER BOOK (owner 2026-12-12: "scan all the holders ... their pnl, holding time, money invested, entry") ──
// Every holder from the token's Transfer scan, each with figures from the token's WHOLE stored tape (one row per swap,
// lib/tapeLegs.ts oneRowPerSwap). Built on the server (lib/server/starknet/holderBook.ts) and, as a fallback, in the
// browser from the terminal's top holders + loaded trades. Unknown is null (shown "-"), never 0.

/** One wallet's trades, oldest first, with what the book needs beyond the P&L. */
export interface BookTrade extends PnlTrade {
  /** the STRK the trade paid / received when its quote was STRK; null = another or unknown quote */
  quoteStrk?: number | null;
}

export interface WalletBook extends PnlBook {
  buys: number;
  sells: number;
  /** USD of every buy (at the time); null when a buy had no USD value */
  investedUsd: number | null;
  /** STRK of every buy; null when a buy was quoted in something else (or unknown) */
  investedStrk: number | null;
  /** USD every sell received; null when a sell had no USD value */
  soldUsd: number | null;
  /** unix seconds the trade-net position last went from zero to non-zero; null = never */
  heldSince: number | null;
  /** unix seconds of its first and last trade (any side); null = none */
  firstTrade: number | null;
  lastTrade: number | null;
  /** round trips: bought again after selling out (at least REENTRY_SOLD of the cycle's peak) */
  reentries: number;
}

// ── RE-ENTRIES (owner 2026-12-12: "history of those who sold and bought again") ──
/** A cycle ends when a sell leaves at most 5% of the cycle's peak position (95% or more sold); a later buy re-enters. */
export const REENTRY_SOLD = 0.95;
export interface CycleState { bal: number; peak: number; out: boolean }
export const CYCLE0: CycleState = { bal: 0, peak: 0, out: false };
/** One trade through the cycle rule: the state after it and whether it was an exit or a re-entry. */
export function cycleStep(s: CycleState, side: "buy" | "sell", q: number): { s: CycleState; mark: "exit" | "reentry" | null } {
  if (!(q > 0)) return { s, mark: null };
  if (side === "buy") {
    const bal = s.bal + q;
    if (s.out) return { s: { bal, peak: bal, out: false }, mark: "reentry" };
    return { s: { bal, peak: Math.max(s.peak, bal), out: false }, mark: null };
  }
  const bal = Math.max(0, s.bal - q);
  if (!s.out && s.peak > 0 && bal <= s.peak * (1 - REENTRY_SOLD) + 1e-9) return { s: { bal, peak: s.peak, out: true }, mark: "exit" };
  return { s: { ...s, bal }, mark: null };
}

export interface TimelineTrade { time: number; side: "buy" | "sell"; tokenAmount: number; valueUsd: number | null; txHash?: string }
export interface TimelineRow extends TimelineTrade { priceUsd: number | null; balance: number; mark: "exit" | "reentry" | null; cycle: number }
export interface Cycle { n: number; from: number; to: number | null; boughtTokens: number; soldTokens: number; investedUsd: number | null; soldUsd: number | null; realizedUsd: number | null }
/** A wallet's trades (any order) as a timeline with the running balance, exits and re-entries marked, and the realized
 *  P&L per cycle (average cost inside the cycle; null when a USD value is unknown). `start`: tokens held before (an allocation, no cost). */
export function walletTimeline(trades: readonly TimelineTrade[], start = 0): { rows: TimelineRow[]; cycles: Cycle[]; reentries: number } {
  let s: CycleState = start > 0 ? { bal: start, peak: start, out: false } : CYCLE0;
  const rows: TimelineRow[] = [], cycles: Cycle[] = [];
  // (one average cost across cycles: what is left after an exit carries its cost into the next cycle)
  let cost = 0, held = start, costOk = true, reentries = 0;
  for (const t of [...trades].sort((a, b) => a.time - b.time)) {
    const q = Number(t.tokenAmount);
    if (!(q > 0)) continue;
    const v = t.valueUsd !== null && Number.isFinite(t.valueUsd) && t.valueUsd > 0 ? t.valueUsd : null;
    const r = cycleStep(s, t.side, q);
    if (r.mark === "reentry") reentries++;
    if (!cycles.length || r.mark === "reentry") cycles.push({ n: cycles.length + 1, from: t.time, to: null, boughtTokens: 0, soldTokens: 0, investedUsd: 0, soldUsd: 0, realizedUsd: 0 });
    const c = cycles[cycles.length - 1];
    if (t.side === "buy") {
      c.boughtTokens += q; c.investedUsd = c.investedUsd !== null && v !== null ? c.investedUsd + v : null;
      if (v === null) costOk = false; else cost += v;
      held += q;
    } else {
      const sold = Math.min(q, held);
      c.soldTokens += q; c.soldUsd = c.soldUsd !== null && v !== null ? c.soldUsd + v : null;
      const basis = held > 0 && costOk ? cost * (sold / held) : null;
      c.realizedUsd = c.realizedUsd !== null && v !== null && basis !== null ? c.realizedUsd + v - basis : null;
      if (basis !== null) cost -= basis;
      held = Math.max(0, held - q);
    }
    s = r.s;
    if (r.mark === "exit") c.to = t.time;
    rows.push({ ...t, priceUsd: v !== null ? v / q : null, balance: s.bal, mark: r.mark, cycle: c.n });
  }
  return { rows, cycles, reentries };
}

/** pnlBooks plus counts, totals and the hold start. `start`: tokens a wallet held before its first trade (a launch
 *  allocation) and since when; they count toward the position (hold time) but never toward the cost. */
export function walletBooks(trades: readonly BookTrade[], key: (a: string) => string, start?: ReadonlyMap<string, { tokens: number; at: number }>): Map<string, WalletBook> {
  const base = pnlBooks(trades, key);
  const out = new Map<string, WalletBook>();
  const pos = new Map<string, number>();
  for (const [k, b] of base) out.set(k, { ...b, buys: 0, sells: 0, investedUsd: 0, investedStrk: 0, soldUsd: 0, heldSince: null, firstTrade: null, lastTrade: null, reentries: 0 });
  const cyc = new Map<string, CycleState>();
  for (const [k, s] of start ?? []) if (s.tokens > 0) cyc.set(k, { bal: s.tokens, peak: s.tokens, out: false });
  for (const [k, s] of start ?? []) {
    const b = out.get(k);
    if (b && s.tokens > 0) { pos.set(k, s.tokens); b.heldSince = s.at; }
  }
  const sorted = [...trades].sort((a, b) => a.time - b.time);
  for (const t of sorted) {
    const k = t.trader ? key(t.trader) : "";
    const q = Number(t.tokenAmount);
    const b = k ? out.get(k) : undefined;
    if (!b || !(q > 0)) continue;
    const v = Number(t.valueUsd);
    const usdOk = v > 0 && Number.isFinite(v);
    const strk = t.quoteStrk;
    const p0 = pos.get(k) ?? 0;
    if (b.firstTrade === null) b.firstTrade = t.time;
    b.lastTrade = t.time;
    const cs = cycleStep(cyc.get(k) ?? CYCLE0, t.side, q);
    cyc.set(k, cs.s);
    if (cs.mark === "reentry") b.reentries++;
    if (t.side === "buy") {
      b.buys++;
      b.investedUsd = b.investedUsd !== null && usdOk ? b.investedUsd + v : null;
      b.investedStrk = b.investedStrk !== null && typeof strk === "number" && strk > 0 && Number.isFinite(strk) ? b.investedStrk + strk : null;
      const p1 = p0 + q;
      if (p0 <= q * 1e-6 && p1 > 0) b.heldSince = t.time;
      pos.set(k, p1);
    } else {
      b.sells++;
      b.soldUsd = b.soldUsd !== null && usdOk ? b.soldUsd + v : null;
      const p1 = Math.max(0, p0 - q);
      if (p1 <= Math.max(p0, q) * 1e-6) b.heldSince = null;
      pos.set(k, p1);
    }
  }
  for (const b of out.values()) if (b.buys === 0) { b.investedUsd = null; b.investedStrk = null; }
  return out;
}

export type HolderKind = "wallet" | "pool" | "contract";

/** One holder's row: everything but the figures that move with the price (rowFigures). */
export interface HolderRow {
  address: string;
  /** whole tokens */
  balance: number;
  /** % of supply; null = supply unknown */
  pct: number | null;
  kind: HolderKind;
  /** a pool / contract's label ("Ekubo pools", "LP lock"...) */
  label?: string;
  /** STARKPad's own platform / owner wallet */
  platform?: boolean;
  bought: number;
  sold: number;
  buys: number;
  sells: number;
  investedUsd: number | null;
  investedStrk: number | null;
  soldUsd: number | null;
  /** average buy price (USD per token) and the market cap at it */
  avgEntryUsd: number | null;
  entryMcapUsd: number | null;
  /** cost (USD) of the part of the balance its buys explain; null = none or unknown */
  costUsd: number | null;
  /** tokens of the balance its buys explain */
  boughtHeld: number;
  realizedUsd: number | null;
  /** tokens it holds beyond what buys minus sells explain (an airdrop, allocation or transfer in) */
  receivedTokens: number;
  received: boolean;
  /** received and never bought */
  receivedOnly: boolean;
  /** of the received tokens, a launch allocation */
  allocation: number;
  firstBuy: number | null;
  /** hold start: since it last went from zero to non-zero (trades, or its launch allocation) */
  since: number | null;
  /** unix seconds of its first and last trade (any side); null = none in the history */
  firstTrade: number | null;
  lastTrade: number | null;
  /** a past investor: traded this token and holds none now (owner 2026-12-12: "including all holders and investors") */
  exited?: boolean;
  /** times it sold out (95% or more of a cycle's peak) and bought again (REENTRY_SOLD); 0 = none */
  reentries: number;
  /** a pump.fun Starknet account (lib/starknet/pumpFun.ts PumpTag): how it is known, and pump.fun's public profile */
  pumpFun?: { how: "class" | "trade" | "pool"; username?: string; evm?: string; svm?: string };
}

export interface RowOptions {
  /** whole-token supply; 0 = unknown */
  supply: number;
  key: (a: string) => string;
  /** launch allocations, whole tokens per canonical address */
  allocations?: ReadonlyMap<string, number>;
  /** pools / contracts by canonical address -> label */
  pools?: ReadonlyMap<string, string>;
  contracts?: ReadonlyMap<string, string>;
  platform?: ReadonlySet<string>;
  /** unix seconds of the launch (an allocation's hold start) */
  launchAt?: number;
  /** relative slack before a balance counts as "beyond its buys" (0.01 for exact balances, 0.02 for rounded %) */
  slack?: number;
}

const EPS_T = 1e-9;

/** Every holder's row from its exact balance and its book. Order kept. */
export function holderRows(holders: readonly { address: string; balance: number }[], books: ReadonlyMap<string, WalletBook>, o: RowOptions): HolderRow[] {
  const slack = o.slack ?? 0.01;
  return holders.map((h) => {
    const k = o.key(h.address);
    const bal = h.balance > 0 && Number.isFinite(h.balance) ? h.balance : 0;
    const b = books.get(k);
    const poolLabel = o.pools?.get(k);
    const contractLabel = o.contracts?.get(k);
    const kind: HolderKind = poolLabel ? "pool" : contractLabel ? "contract" : "wallet";
    const bought = b?.bought ?? 0, sold = b?.sold ?? 0;
    const net = Math.max(0, bought - sold);
    const excess = bal - net;
    const tol = Math.max(bal, bought) * slack + EPS_T;
    const received = kind === "wallet" && ((b?.uncoveredSell ?? false) || excess > tol);
    const receivedTokens = received ? Math.max(0, excess) : 0;
    const alloc = o.allocations?.get(k) ?? 0;
    const boughtHeld = b ? Math.min(bal, b.basisTokens) : 0;
    const costUsd = !b || b.unknownValue || b.basisTokens <= EPS_T || boughtHeld <= EPS_T ? null : b.basisUsd * (boughtHeld / b.basisTokens);
    const avgEntryUsd = b && b.investedUsd !== null && b.investedUsd > 0 && bought > EPS_T ? b.investedUsd / bought : null;
    const realizedUsd = !b || b.unknownValue || b.uncoveredSell ? null : b.sells ? b.realizedUsd : 0;
    return {
      address: h.address, balance: bal, pct: o.supply > 0 ? (bal / o.supply) * 100 : null, kind,
      ...(poolLabel || contractLabel ? { label: poolLabel || contractLabel } : {}),
      ...(o.platform?.has(k) ? { platform: true } : {}),
      bought, sold, buys: b?.buys ?? 0, sells: b?.sells ?? 0,
      investedUsd: b?.investedUsd ?? null, investedStrk: b?.investedStrk ?? null, soldUsd: b && b.sells ? b.soldUsd : b ? 0 : null,
      avgEntryUsd, entryMcapUsd: avgEntryUsd !== null && o.supply > 0 ? avgEntryUsd * o.supply : null,
      costUsd, boughtHeld, realizedUsd,
      receivedTokens, received, receivedOnly: received && bought <= EPS_T,
      allocation: received ? Math.min(alloc, receivedTokens || alloc) : 0,
      firstBuy: b?.firstBuy ?? null,
      firstTrade: b?.firstTrade ?? null,
      reentries: b?.reentries ?? 0,
      lastTrade: b?.lastTrade ?? null,
      since: b ? b.heldSince : alloc > 0 && bal > 0 && o.launchAt ? o.launchAt : null,
    };
  });
}

/** PAST INVESTORS (owner 2026-12-12: "make sure you're including all holders and investors"): every wallet the same
 *  tape saw trade that is not in the holder list, as a row with balance 0 and `exited: true` (its realized P&L, invested,
 *  sold, first / last trade). `exact`: the holder list is the complete Transfer scan, so "not in it" means it holds none;
 *  otherwise (top holders only, or a scan still reading) a wallet counts as exited only when its own trades net to zero.
 *  Largest invested first, at most `max` (the count is always the full one). No chain read: the books are the tape's. */
export function exitedRows(holders: readonly { address: string }[], books: ReadonlyMap<string, WalletBook>, o: RowOptions & { exact: boolean; max?: number }): { rows: HolderRow[]; count: number; truncated: boolean } {
  const held = new Set(holders.map((h) => o.key(h.address)));
  const slack = o.slack ?? 0.01;
  const keys: string[] = [];
  for (const [k, b] of books) {
    if (!k || held.has(k) || b.buys + b.sells === 0) continue;
    if (!o.exact && b.bought - b.sold > Math.max(b.bought, b.sold) * slack + EPS_T) continue;
    keys.push(k);
  }
  const inv = (k: string) => books.get(k)?.investedUsd ?? -1;
  keys.sort((a, b) => inv(b) - inv(a) || (books.get(b)?.lastTrade ?? 0) - (books.get(a)?.lastTrade ?? 0));
  const max = o.max ?? Infinity;
  const rows = holderRows(keys.slice(0, max).map((address) => ({ address, balance: 0 })), books, o).map((r) => ({ ...r, exited: true }));
  return { rows, count: keys.length, truncated: keys.length > max };
}

export interface RowFigures {
  /** the bought part at the price now minus its cost; null = unknown */
  unrealizedUsd: number | null;
  totalUsd: number | null;
  /** total / invested, %; null = unknown */
  totalPct: number | null;
  /** value now of the whole balance; null = price unknown */
  valueUsd: number | null;
  held: string;
}

/** The figures that move with the price. */
export function rowFigures(r: HolderRow, priceUsd: number, nowSec: number): RowFigures {
  const px = priceUsd > 0 && Number.isFinite(priceUsd) ? priceUsd : 0;
  const unrealizedUsd = r.costUsd !== null && px > 0 ? r.boughtHeld * px - r.costUsd : null;
  const totalUsd = r.realizedUsd !== null && (unrealizedUsd !== null || r.boughtHeld <= EPS_T) && r.buys > 0 ? r.realizedUsd + (unrealizedUsd ?? 0) : null;
  const totalPct = totalUsd !== null && r.investedUsd !== null && r.investedUsd > 0 ? (totalUsd / r.investedUsd) * 100 : null;
  return {
    unrealizedUsd, totalUsd, totalPct,
    valueUsd: px > 0 ? r.balance * px : null,
    held: r.balance <= EPS_T ? "sold" : r.since === null ? "-" : holdText(nowSec - r.since),
  };
}

/** Sold any of it, ever (owner 2026-12-13 "hide those who sold"): a sell on the tape or tokens sent away as a sale. */
export const hasSold = (r: Pick<HolderRow, "sells" | "sold">): boolean => r.sells > 0 || r.sold > 0;

export interface BookFilter {
  /** owner 2026-12-13: only the wallets that left (traded and hold none now) */
  exitedOnly?: boolean;
  /** owner 2026-12-13: hide every wallet that sold any amount (insiders stay visible, as with every filter) */
  hideSellers?: boolean;
  /** canonical addresses of the desk's own wallets (this tab only) */
  mine: ReadonlySet<string>;
  /** canonical insiders (DEV / linked): never hidden by any filter but hideOurs on a desk wallet */
  insiders: ReadonlySet<string>;
  hideOurs: boolean;
  hideReceived: boolean;
  /** hide wallets holding only a launch allocation (no buys); the DEV wallet stays (owner 2026-12-12) */
  hideAllocations?: boolean;
  /** the token creator (DEV): never hidden by hideAllocations */
  creator?: string | null;
  hideContracts: boolean;
  /** hide past investors (exited: traded, hold none now); the toggle "Show exited investors" is on by default */
  hideExited?: boolean;
  /** only wallets that sold out and bought again (the "Re-entered only" chip) */
  reentryOnly?: boolean;
  /** only pump.fun Starknet accounts (the "pump.fun holders" chip) */
  pumpOnly?: boolean;
  minBalance: number;
  minInvestedUsd: number;
  key: (a: string) => string;
}

/** The rows the filters keep. */
export function filterRows<R extends HolderRow>(rows: readonly R[], f: BookFilter): R[] {
  return rows.filter((r) => {
    const k = f.key(r.address);
    const ours = f.mine.has(k) || !!r.platform;
    if (f.hideOurs && ours) return false;
    if (f.reentryOnly && !(r.reentries > 0)) return false;
    if (f.pumpOnly && !r.pumpFun) return false;
    if (f.exitedOnly && !r.exited) return false;
    // owner 2026-12-12 "hide allocations ... doesn't work": an allocation wallet is usually also "linked" (it received
    // tokens in the launch transaction), so this must run before the insider rule. It hides every wallet whose tokens
    // came from a launch allocation and that never bought (holding or sold); one that also bought stays as an investor.
    // The token's creator (DEV) stays visible.
    if (f.hideAllocations && r.allocation > 0 && r.receivedOnly && !(f.creator && f.key(f.creator) === k)) return false;
    if (f.insiders.has(k)) return true;
    if (f.hideExited && !f.exitedOnly && r.exited) return false;
    if (f.hideSellers && hasSold(r)) return false;
    if (f.hideContracts && r.kind !== "wallet") return false;
    if (f.hideReceived && r.receivedOnly) return false;
    if (f.minBalance > 0 && !(r.balance >= f.minBalance)) return false;
    if (f.minInvestedUsd > 0 && !(r.investedUsd !== null && r.investedUsd >= f.minInvestedUsd)) return false;
    return true;
  });
}

/** The summary of a shown set: wallets only (pools and contracts are never in the stats). */
export function bookSummary(rows: readonly HolderRow[], priceUsd: number, nowSec: number): { wallets: number; holders: number; exited: number; investedUsd: number; investedUnknown: number; realizedUsd: number; realizedUnknown: number; unrealizedUsd: number; unrealizedUnknown: number } {
  let wallets = 0, holders = 0, exited = 0, investedUsd = 0, investedUnknown = 0, realizedUsd = 0, realizedUnknown = 0, unrealizedUsd = 0, unrealizedUnknown = 0;
  for (const r of rows) {
    if (r.kind !== "wallet") continue;
    wallets++;
    if (r.exited) exited++; else holders++;
    if (r.sells > 0) { if (r.realizedUsd === null) realizedUnknown++; else realizedUsd += r.realizedUsd; }
    if (r.buys > 0) { if (r.investedUsd === null) investedUnknown++; else investedUsd += r.investedUsd; }
    if (r.boughtHeld > EPS_T) {
      const u = rowFigures(r, priceUsd, nowSec).unrealizedUsd;
      if (u === null) unrealizedUnknown++; else unrealizedUsd += u;
    }
  }
  return { wallets, holders, exited, investedUsd, investedUnknown, realizedUsd, realizedUnknown, unrealizedUsd, unrealizedUnknown };
}

// ── OTHER HOLDERS' P&L (owner 2026-12-12: "we can consider others pnls .. like other holders aside from allocation and
// other stuff"): the organic holders only (no launch-allocation-only wallets, no desk wallets, no platform / owner
// wallets, no pools / contracts; each group can be included), exited investors on or off. Unknown is never zero: every
// sum says how many wallets it could not count.

export interface OrganicOptions {
  key: (a: string) => string;
  /** the desk's own wallets (canonical) */
  mine: ReadonlySet<string>;
  include?: { allocations?: boolean; desk?: boolean; platform?: boolean; contracts?: boolean; exited?: boolean };
  priceUsd: number;
  nowSec: number;
  /** whole-token supply (0 = unknown: no market cap at entry) */
  supply: number;
}

/** P&L buckets on a wallet's total P&L %: over +100; over +20 up to +100; 0 up to +20; -20 up to below 0; below -20. */
export const PNL_BUCKETS = [">+100%", "+20..100%", "0..20%", "-20..0%", "< -20%"] as const;
export const bucketOf = (pct: number): number => (pct > 100 ? 0 : pct > 20 ? 1 : pct >= 0 ? 2 : pct >= -20 ? 3 : 4);

export interface OrganicSummary {
  wallets: number;
  investedUsd: number; investedUnknown: number;
  realizedUsd: number; realizedUnknown: number;
  unrealizedUsd: number; unrealizedUnknown: number;
  totalUsd: number; totalUnknown: number;
  /** total P&L over what those wallets invested (wallets with both known); null = none */
  totalPct: number | null;
  inProfit: number; atLoss: number; flat: number;
  /** in profit / wallets with a known total; null = none known */
  pctInProfit: number | null;
  /** cost-weighted: every buy's USD over every bought token; null = unknown */
  avgEntryUsd: number | null;
  avgEntryMcapUsd: number | null;
  /** price at which the group's total P&L is zero: (cost of the bought tokens held - realized) / bought tokens held; 0 =
   *  in profit at any price; null = unknown (nothing bought held, or a figure unknown) */
  breakEvenUsd: number | null;
  /** median hold (seconds) of the wallets holding now with a known start; null = none */
  medianHoldSec: number | null;
  best: { address: string; totalUsd: number; totalPct: number | null } | null;
  worst: { address: string; totalUsd: number; totalPct: number | null } | null;
  buckets: number[];
  bucketUnknown: number;
}

/** Which rows are "organic" under the options (the summary's scope). */
export function organicRows<R extends HolderRow>(rows: readonly R[], o: Pick<OrganicOptions, "key" | "mine" | "include">): R[] {
  const inc = o.include ?? {};
  return rows.filter((r) => {
    if (r.kind !== "wallet" && !inc.contracts) return false;
    if (r.platform && !inc.platform) return false;
    if (o.mine.has(o.key(r.address)) && !inc.desk) return false;
    if (r.allocation > 0 && r.receivedOnly && !inc.allocations) return false;
    if (r.exited && inc.exited === false) return false;
    return true;
  });
}

export function organicSummary(all: readonly HolderRow[], o: OrganicOptions): OrganicSummary {
  const rows = organicRows(all, o);
  const s: OrganicSummary = {
    wallets: rows.length, investedUsd: 0, investedUnknown: 0, realizedUsd: 0, realizedUnknown: 0, unrealizedUsd: 0, unrealizedUnknown: 0,
    totalUsd: 0, totalUnknown: 0, totalPct: null, inProfit: 0, atLoss: 0, flat: 0, pctInProfit: null, avgEntryUsd: null, avgEntryMcapUsd: null,
    breakEvenUsd: null, medianHoldSec: null, best: null, worst: null, buckets: PNL_BUCKETS.map(() => 0), bucketUnknown: 0,
  };
  let invForPct = 0, totForPct = 0, entryUsd = 0, entryTok = 0, beCost = 0, beHeld = 0, beOk = true;
  const holds: number[] = [];
  for (const r of rows) {
    const f = rowFigures(r, o.priceUsd, o.nowSec);
    if (r.buys > 0) {
      if (r.investedUsd === null) s.investedUnknown++;
      else { s.investedUsd += r.investedUsd; if (r.bought > EPS_T) { entryUsd += r.investedUsd; entryTok += r.bought; } }
    }
    if (r.sells > 0) { if (r.realizedUsd === null) s.realizedUnknown++; else s.realizedUsd += r.realizedUsd; }
    if (r.boughtHeld > EPS_T) { if (f.unrealizedUsd === null) s.unrealizedUnknown++; else s.unrealizedUsd += f.unrealizedUsd; }
    if (r.buys > 0) {
      if (f.totalUsd === null) s.totalUnknown++;
      else {
        s.totalUsd += f.totalUsd;
        if (f.totalUsd > 0) s.inProfit++; else if (f.totalUsd < 0) s.atLoss++; else s.flat++;
        if (r.investedUsd !== null && r.investedUsd > 0) { invForPct += r.investedUsd; totForPct += f.totalUsd; }
        if (!s.best || f.totalUsd > s.best.totalUsd) s.best = { address: r.address, totalUsd: f.totalUsd, totalPct: f.totalPct };
        if (!s.worst || f.totalUsd < s.worst.totalUsd) s.worst = { address: r.address, totalUsd: f.totalUsd, totalPct: f.totalPct };
      }
      if (f.totalPct === null) s.bucketUnknown++; else s.buckets[bucketOf(f.totalPct)]++;
      // break-even: every buyer's cost of what it still holds and its realized P&L must be known
      if (r.boughtHeld > EPS_T) { if (r.costUsd === null) beOk = false; else { beCost += r.costUsd; beHeld += r.boughtHeld; } }
      if (r.sells > 0) { if (r.realizedUsd === null) beOk = false; else beCost -= r.realizedUsd; }
    }
    if (r.balance > EPS_T && r.since !== null && o.nowSec >= r.since) holds.push(o.nowSec - r.since);
  }
  if (invForPct > 0) s.totalPct = (totForPct / invForPct) * 100;
  const known = s.inProfit + s.atLoss + s.flat;
  if (known) s.pctInProfit = (s.inProfit / known) * 100;
  if (entryTok > EPS_T) { s.avgEntryUsd = entryUsd / entryTok; s.avgEntryMcapUsd = o.supply > 0 ? s.avgEntryUsd * o.supply : null; }
  if (beOk && beHeld > EPS_T) s.breakEvenUsd = Math.max(0, beCost / beHeld);
  if (holds.length) { holds.sort((a, b) => a - b); const m = holds.length >> 1; s.medianHoldSec = holds.length % 2 ? holds[m] : (holds[m - 1] + holds[m]) / 2; }
  return s;
}
