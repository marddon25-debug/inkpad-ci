import "server-only";
import { getAddress } from "viem";
import { getChain } from "../chains";
import { clientsFor } from "./client";
import { getTrades, listTokens, type TokenSummary, type Trade } from "./read";
import { getPrefs, profileActivity, type PublicActivity } from "./profiles";
import { mapLimited, swrCache } from "./cache";

/**
 * Wallet behaviour derived from the decoded trade tape: leaderboards, a "smart money is
 * buying" rail, and the per-token "tracked wallets" panel.
 *
 * ─────────────────────────── THE DISCLOSURE RULE ───────────────────────────
 * This app shipped an OPT-IN PnL feature. lib/server/profiles.ts builds its outward payload
 * by whitelist so a wallet that never signed the opt-in publishes counts and timestamps
 * only - no sizes, no entry prices, no volume, nothing a PnL is derivable from. A public
 * leaderboard carrying realised PnL for everyone would publish exactly what that feature
 * promises to withhold, and would make the opt-in a lie. So:
 *
 *   For a wallet that has NOT opted in, every field this module publishes must already be
 *   published, for that same wallet, by profiles.publicActivity(..., share: false).
 *
 * That whitelist is counts + timestamps: trades, buys, sells, tokens traded, first/last
 * activity. Anything outside it does not ship for that wallet. Consequences, deliberately:
 *
 *   - WIN RATE does not ship for non-consenting wallets. It is the sign of each closed
 *     position's realised PnL, and `wins`/`losses` live inside profiles' PublicPnl block -
 *     the same block the opt-in gates. Ranking strangers by it would contradict the module
 *     that owns the promise, whatever the ratio framing suggests.
 *   - AVERAGE HOLD TIME does not ship either. Entry time + exit time, read against the
 *     token's public price tape, is a per-position percentage return: PnL without the
 *     currency sign.
 *   - EARLY-ENTRY RATE does not ship either. Entry rank within a token's tape is an entry
 *     PRICE proxy - on a bonding curve, price is a function of cumulative volume.
 *
 * All three are computed ONLY for wallets that opted in, and the outward row is built by
 * whitelist (`publicRow`) rather than by deleting fields off an internal object, because a
 * deleted field comes back the moment someone adds a spread.
 *
 * FAIL CLOSED: consent is read through profiles.profileActivity, which applies the gate
 * itself - this module never computes anyone's PnL, it only ever receives a PnL that
 * profiles decided to send. If that read fails, or the KV holding the prefs is unreachable
 * (kvLoad returns its fallback, so prefs default to private), the wallet is simply not
 * tracked. There is no path where an unreadable opt-in publishes a record.
 *
 * WHAT THIS DOES NOT CLAIM: that anyone's trading is private. The tape is public on-chain,
 * and this app already serves it verbatim at /api/token/<addr>/trades, trader addresses and
 * sizes included. The honest claim, and the only one the UI makes, is "we do not publish
 * this", never "nobody can see this".
 */

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** Newest N launches whose tape is aggregated. MUST stay <= profiles' own MAX_SCAN (40):
 *  consent + PnL come from profileActivity, which scans that many, so a wider scan here
 *  would rank wallets on tokens their record never covered. */
const MAX_SCAN = 40;
/** Wallets we resolve consent for, most active first. A bounded shortlist: each one costs
 *  a profileActivity pass. The payload reports the number so the UI can say it out loud. */
const RESOLVE_MAX = 40;
/** Aggregates kept after the sweep. Bounds memory - the tape is keyed by addresses anyone
 *  can mint, so the working map is capped too. */
const KEEP = 200;
const MAX_WALLETS = 20_000;
/** A first trade inside a token's first N trades counts as an early entry. */
const EARLY_TRADES = 20;
/** Tokens with a thinner tape than this do not count toward early-entry rate: on a 5-trade
 *  token everyone is "early", which would be true and meaningless. */
const MIN_TAPE = 20;
const BUY_WINDOW_SEC = 24 * 3600;
const BOARD_MAX = 25;
const RAIL_MAX = 8;

/** The bar a tracked wallet clears to count as "smart money" on the rail. Exported so the
 *  UI states the same numbers it filters on. */
export const SMART_BAR = { minClosed: 3, minWinRatePct: 50 } as const;

// ---------------------------------------------------------------------------
// Outward types
// ---------------------------------------------------------------------------

/** Performance. Present ONLY on a wallet that signed the PnL opt-in. */
export interface WalletRecord {
  realizedUsd: number;
  volumeUsd: number;
  /** THE SAME TWO FIGURES IN QUOTE UNITS, plus the reads that did not come back.
   *
   *  Both USD figures are `<a quote figure> * <that asset's USD price>`, and this board used
   *  to publish only the products - so with CoinGecko refused it RANKED WALLETS, by name and
   *  by address, on ./server/prices' fixed anchor. `quoteSymbol` is "" when the wallet's
   *  pairs do not share one asset, which is the case `lib/usd.ts` withholds rather than
   *  inventing a unit for. See `PublicPnl` in ./profiles.ts, which computes them. */
  realizedQuote: number;
  volumeQuote: number;
  quoteSymbol: string;
  unread: string[];
  closed: number; // closed positions
  wins: number;
  losses: number;
  /** -1 when there is no closed position to rate. */
  winRatePct: number;
  /** Seconds from first buy to last sell, averaged over closed tokens. -1 = unknown. */
  avgHoldSec: number;
  /** Share of qualifying tokens entered inside the first EARLY_TRADES trades. -1 = unknown. */
  earlyPct: number;
  /** A sell with no tracked cost basis - the realised figure is incomplete, not just rough. */
  partial: boolean;
}

/** What EVERY wallet gets: counts + timestamps. Identical set to profiles' share:false payload. */
export interface WalletRow {
  address: string;
  launches: number; // distinct tokens traded
  trades: number;
  buys: number;
  sells: number;
  firstTrade: number;
  lastTrade: number;
  /** True when this wallet publishes its track record. Public on purpose: the board has to
   *  be able to say "not listed here, by choice" rather than silently omit. */
  tracked: boolean;
  record?: WalletRecord;
}

export interface SmartBuy {
  address: string;
  name: string;
  symbol: string;
  logo: string;
  /** How many tracked wallets bought inside the window. Never a size. */
  wallets: number;
  buyers: string[];
  lastAt: number;
}

export interface WalletBoard {
  chain: string;
  at: number;
  /** Ranked on realised PnL. Opted-in wallets only. */
  tracked: WalletRow[];
  /** Ranked on launches traded. Every wallet - counts only, no record block. */
  active: WalletRow[];
  buying: SmartBuy[];
  /** Distinct wallets seen in the scan. */
  wallets: number;
  /** How many of the shortlist publish a record. */
  trackedCount: number;
  /** How many wallets we could resolve consent for at all (the shortlist size). */
  resolved: number;
  scanned: number;
  total: number;
  truncated: boolean;
  windowHours: number;
  /** The rail's bar, shipped rather than restated: the UI must never quote a threshold it
   *  did not filter on. */
  smartBar: { minClosed: number; minWinRatePct: number };
}

/** One tracked wallet's activity on one token. Only ever built for opted-in wallets. */
export interface TokenWalletRow {
  address: string;
  buys: number;
  sells: number;
  lastAt: number;
  holding: boolean;
  realizedUsd: number;
  /** The same figure in the pair's own quote asset, its unit, and the reads that failed.
   *  One token, so there IS always a unit here - see `WalletRecord` for why it is carried. */
  realizedQuote: number;
  quoteSymbol: string;
  unread: string[];
}

export interface TokenWallets {
  chain: string;
  token: string;
  rows: TokenWalletRow[];
  /** Tracked wallets on the chain, so "none here" reads differently from "none anywhere". */
  tracked: number;
  resolved: number;
}

// ---------------------------------------------------------------------------
// Internal aggregation (never leaves this module)
// ---------------------------------------------------------------------------

interface TokAgg {
  address: string;
  buys: number;
  sells: number;
  firstBuyAt: number;
  lastSellAt: number;
  lastBuyAt: number;
  lastAt: number;
  entryRank: number; // index of this wallet's first trade within the token's tape
  tapeLen: number;
}

interface Agg {
  address: string;
  trades: number;
  buys: number;
  sells: number;
  firstTrade: number;
  lastTrade: number;
  tokens: Map<string, TokAgg>;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Addresses that appear in the tape but are not traders: the venue's own contracts. */
function infraAddresses(chainKey: string, tokens: TokenSummary[]): Set<string> {
  const out = new Set<string>(["0x0000000000000000000000000000000000000000"]);
  try {
    const a = clientsFor(chainKey).addr;
    for (const v of [a.launchpad, a.router, a.weth, a.locker, a.factory]) out.add(String(v).toLowerCase());
  } catch {
    /* chain clients unavailable - the token/pool filter below still applies */
  }
  for (const t of tokens) {
    out.add(t.address.toLowerCase());
    if (t.pool) out.add(t.pool.toLowerCase());
    if (t.vault) out.add(t.vault.toLowerCase());
  }
  return out;
}

/** Fold one token's tape into the per-wallet map. Chronological (getTrades sorts ascending),
 *  which is what makes `entryRank` meaningful. */
function foldTape(by: Map<string, Agg>, token: TokenSummary, trades: Trade[], skip: Set<string>): void {
  const tl = token.address.toLowerCase();
  const tapeLen = trades.length;
  trades.forEach((t, i) => {
    const w = (t.trader || "").toLowerCase();
    if (!w || skip.has(w)) return;
    let a = by.get(w);
    if (!a) {
      if (by.size >= MAX_WALLETS) return; // bounded: addresses are free to mint
      a = { address: t.trader, trades: 0, buys: 0, sells: 0, firstTrade: 0, lastTrade: 0, tokens: new Map() };
      by.set(w, a);
    }
    const time = num(t.time);
    a.trades++;
    if (t.side === "buy") a.buys++;
    else a.sells++;
    if (time > 0 && (a.firstTrade === 0 || time < a.firstTrade)) a.firstTrade = time;
    if (time > a.lastTrade) a.lastTrade = time;

    let k = a.tokens.get(tl);
    if (!k) {
      k = { address: token.address, buys: 0, sells: 0, firstBuyAt: 0, lastSellAt: 0, lastBuyAt: 0, lastAt: 0, entryRank: i, tapeLen };
      a.tokens.set(tl, k);
    }
    if (t.side === "buy") {
      k.buys++;
      if (k.firstBuyAt === 0 || (time > 0 && time < k.firstBuyAt)) k.firstBuyAt = time;
      if (time > k.lastBuyAt) k.lastBuyAt = time;
    } else {
      k.sells++;
      if (time > k.lastSellAt) k.lastSellAt = time;
    }
    if (time > k.lastAt) k.lastAt = time;
  });
}

/** Average seconds from first buy to last sell, over tokens this wallet actually closed.
 *  -1 = nothing closed, i.e. unknown rather than zero. */
function avgHold(a: Agg): number {
  let sum = 0;
  let n = 0;
  for (const k of a.tokens.values()) {
    if (k.buys === 0 || k.sells === 0) continue;
    // Both ends must be REAL timestamps. A pool swap whose block header could not be read
    // carries time 0, and 0 as the entry would report a 56-year hold.
    if (k.firstBuyAt <= 0 || k.lastSellAt <= 0) continue;
    const d = k.lastSellAt - k.firstBuyAt;
    if (d > 0) {
      sum += d;
      n++;
    }
  }
  return n > 0 ? Math.round(sum / n) : -1;
}

/** Share of tokens (with a tape thick enough to mean anything) this wallet entered early. */
function earlyPct(a: Agg): number {
  let hits = 0;
  let n = 0;
  for (const k of a.tokens.values()) {
    if (k.tapeLen < MIN_TAPE) continue;
    n++;
    if (k.entryRank < EARLY_TRADES) hits++;
  }
  return n > 0 ? Math.round((hits / n) * 100) : -1;
}

// ---------------------------------------------------------------------------
// The outward row - built by whitelist, not by redaction
// ---------------------------------------------------------------------------

/**
 * Passing a `record` is the ONLY way a money field reaches the wire. It is not computed and
 * then hidden: on a non-consenting wallet the returned object has no `record` key at all,
 * so a later `{...row, ...something}` cannot resurrect it.
 *
 * `tracked` is a separate input because the activity board wants the FLAG without the
 * block - it is honest to mark a wallet that publishes a record while still not repeating
 * the record there. The flag itself leaks nothing new: profiles already ships `sharePnl`
 * on every identity, precisely so a surface can say "hidden by the owner" out loud.
 */
function publicRow(a: Agg, tracked: boolean, record: WalletRecord | null): WalletRow {
  const row: WalletRow = {
    address: a.address,
    launches: a.tokens.size,
    trades: a.trades,
    buys: a.buys,
    sells: a.sells,
    firstTrade: a.firstTrade,
    lastTrade: a.lastTrade,
    tracked,
  };
  if (record) row.record = record;
  return row;
}

/** Turn profiles' consented PnL block + our timestamp-derived behaviour into a record.
 *  Returns null unless the wallet genuinely opted in, which is the fail-closed default. */
function recordFrom(act: PublicActivity | null, a: Agg): WalletRecord | null {
  if (!act || act.sharePnl !== true || !act.pnl) return null; // not shared, or unreadable
  const p = act.pnl;
  const closed = Math.max(0, Math.trunc(num(p.tokens)));
  return {
    realizedUsd: num(p.realizedUsd),
    volumeUsd: num(p.volumeUsd),
    realizedQuote: num(p.realizedQuote),
    volumeQuote: num(p.volumeQuote),
    quoteSymbol: typeof p.quoteSymbol === "string" ? p.quoteSymbol : "",
    unread: Array.isArray(p.unread) ? [...p.unread] : [],
    closed,
    wins: Math.max(0, Math.trunc(num(p.wins))),
    losses: Math.max(0, Math.trunc(num(p.losses))),
    winRatePct: closed > 0 ? Math.round((num(p.wins) / closed) * 100) : -1,
    avgHoldSec: avgHold(a),
    earlyPct: earlyPct(a),
    partial: p.partial === true,
  };
}

/** Does this record clear the "smart money" bar the rail filters on? */
export function isSmart(r: WalletRecord | undefined): boolean {
  if (!r) return false;
  return r.closed >= SMART_BAR.minClosed && r.realizedUsd > 0 && r.winRatePct >= SMART_BAR.minWinRatePct;
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

interface Scan {
  board: WalletBoard;
  /** token(lowercase) -> tracked wallets that traded it. Built in the same pass so the
   *  token panel costs nothing extra. */
  byToken: Map<string, TokenWalletRow[]>;
}

async function scan(chainKey: string): Promise<Scan> {
  const cfg = getChain(chainKey);
  const all = await listTokens(cfg.key).catch(() => [] as TokenSummary[]);
  const tokens = all.slice(0, MAX_SCAN); // listTokens is newest-first
  const skip = infraAddresses(cfg.key, tokens);

  // getTrades is the SAME stale-while-revalidate cache the token page, the chart and the
  // trending scorer already consume, so this sweep is usually cache hits end to end.
  const by = new Map<string, Agg>();
  const tapes = await mapLimited(tokens, 4, async (t) => ({ t, trades: await getTrades(cfg.key, t.address).catch(() => [] as Trade[]) }));
  for (const { t, trades } of tapes) foldTape(by, t, trades, skip);

  const aggs = [...by.values()];
  const wallets = aggs.length;
  // Most active first: that ordering decides BOTH the activity board and which wallets we
  // spend a consent read on. It is not a performance ordering - it cannot be, since nothing
  // performance-shaped is known at this point.
  aggs.sort((x, y) => y.tokens.size - x.tokens.size || y.trades - x.trades || y.lastTrade - x.lastTrade);
  const kept = aggs.slice(0, KEEP);
  const shortlist = kept.slice(0, RESOLVE_MAX);

  // Consent + PnL come from profiles, one wallet at a time. Every failure mode - a throw, a
  // missing prefs blob, an unreachable KV - lands on `null`, which recordFrom() reads as
  // "not shared". There is no branch where an unresolved opt-in publishes a record.
  const acts = await mapLimited(shortlist, 4, async (a) => {
    try {
      return await profileActivity(cfg.key, a.address);
    } catch {
      return null;
    }
  });

  const byToken = new Map<string, TokenWalletRow[]>();
  const trackedRows: WalletRow[] = [];
  const trackedSet = new Set<string>();
  const smart: { agg: Agg; row: WalletRow }[] = [];

  shortlist.forEach((a, i) => {
    const act = acts[i];
    const record = recordFrom(act, a);
    if (!record) return; // not tracked: this wallet contributes nothing beyond its counts
    const row = publicRow(a, true, record);
    trackedRows.push(row);
    trackedSet.add(a.address.toLowerCase());
    if (isSmart(record)) smart.push({ agg: a, row });

    // Per-token detail for the token page. `act` is the consented payload, so openQty and
    // the per-token realised figure are ones this wallet chose to publish.
    for (const t of act?.traded ?? []) {
      const key = t.address.toLowerCase();
      const k = a.tokens.get(key);
      const list = byToken.get(key) ?? [];
      list.push({
        address: row.address,
        buys: num(t.buys),
        sells: num(t.sells),
        lastAt: num(t.lastAt) || (k?.lastAt ?? 0),
        holding: !!t.pnl && num(t.pnl.openQty) > 0,
        realizedUsd: t.pnl ? num(t.pnl.realizedUsd) : 0,
        realizedQuote: t.pnl ? num(t.pnl.realizedQuote) : 0,
        quoteSymbol: t.pnl?.quoteSymbol ?? "",
        unread: t.pnl?.unread ? [...t.pnl.unread] : [],
      });
      byToken.set(key, list);
    }
  });

  for (const list of byToken.values()) list.sort((x, y) => y.lastAt - x.lastAt);

  trackedRows.sort((x, y) => (y.record?.realizedUsd ?? 0) - (x.record?.realizedUsd ?? 0) || (y.record?.winRatePct ?? 0) - (x.record?.winRatePct ?? 0) || y.launches - x.launches);
  // The activity board never carries a record - `null` is passed for EVERY wallet on it,
  // consenting or not, so the money fields cannot appear here by any code path.
  const active = kept.slice(0, BOARD_MAX).map((a) => publicRow(a, trackedSet.has(a.address.toLowerCase()), null));

  // "Smart money is buying": tokens bought inside the window by wallets that clear the bar.
  const now = Date.now() / 1000;
  const meta = new Map(tokens.map((t) => [t.address.toLowerCase(), t]));
  const buys = new Map<string, { t: TokenSummary; buyers: Set<string>; lastAt: number }>();
  for (const { agg, row } of smart) {
    for (const [key, k] of agg.tokens) {
      if (k.lastBuyAt <= 0 || now - k.lastBuyAt > BUY_WINDOW_SEC) continue;
      const t = meta.get(key);
      if (!t) continue;
      const e = buys.get(key) ?? { t, buyers: new Set<string>(), lastAt: 0 };
      e.buyers.add(row.address);
      if (k.lastBuyAt > e.lastAt) e.lastAt = k.lastBuyAt;
      buys.set(key, e);
    }
  }
  const buying: SmartBuy[] = [...buys.values()]
    .map((e) => ({ address: e.t.address, name: e.t.name, symbol: e.t.symbol, logo: e.t.logo, wallets: e.buyers.size, buyers: [...e.buyers], lastAt: e.lastAt }))
    .sort((x, y) => y.wallets - x.wallets || y.lastAt - x.lastAt)
    .slice(0, RAIL_MAX);

  return {
    board: {
      chain: cfg.key,
      at: Date.now(),
      tracked: trackedRows.slice(0, BOARD_MAX),
      active,
      buying,
      wallets,
      trackedCount: trackedRows.length,
      resolved: shortlist.length,
      scanned: tokens.length,
      total: all.length,
      truncated: all.length > tokens.length,
      windowHours: BUY_WINDOW_SEC / 3600,
      smartBar: { minClosed: SMART_BAR.minClosed, minWinRatePct: SMART_BAR.minWinRatePct },
    },
    byToken,
  };
}

// One entry per chain. The sweep is many decoded tapes plus up to RESOLVE_MAX profile
// reads, so it is served stale-while-revalidate like the trending rail. serveStaleOnError
// is safe here ONLY because consent is re-checked outside this cache on every request (see
// below) - a stale board therefore cannot out-live a wallet's decision to stop sharing.
const cached = swrCache<[], Scan>((key) => scan(key), { fresh: 60_000, stale: 300_000, max: 20, serveStaleOnError: true });

/**
 * Re-read the opt-in for the wallets a cached board would publish, OUTSIDE that cache.
 *
 * profiles.profileActivity does the same thing for the same reason: flipping the toggle off
 * must take effect on the very next request, not whenever a cached payload happens to
 * expire. Without this a board could keep publishing a record for up to `stale` after its
 * owner revoked consent, which is exactly the failure the opt-in exists to prevent.
 *
 * Cheap: every wallet resolves against ONE prefs blob, which kvLoad caches for 3s and
 * single-flights, so this is a single read however many rows are on the board. Any failure
 * reads as "no longer sharing" - fail closed, same as everywhere else here.
 */
async function stillSharing(addresses: string[]): Promise<Set<string>> {
  const ok = new Set<string>();
  await mapLimited(addresses, 8, async (a) => {
    try {
      if ((await getPrefs(a)).sharePnl === true) ok.add(a.toLowerCase());
    } catch {
      /* unreadable prefs - stays out of the set */
    }
  });
  return ok;
}

export async function walletsFor(chainKey: string): Promise<WalletBoard> {
  const b = (await cached(clientsFor(chainKey).cfg.key)).board; // STRICT - unknown chain throws
  if (b.tracked.length === 0) return b;
  const ok = await stillSharing(b.tracked.map((r) => r.address));
  if (ok.size === b.tracked.length) return b; // unchanged, the common case

  // Rebuild rather than mutate: the board object is shared with the cache and with every
  // other in-flight request.
  const keep = (a: string) => ok.has(a.toLowerCase());
  const buying = b.buying
    .map((t) => {
      const buyers = t.buyers.filter(keep);
      return { ...t, buyers, wallets: buyers.length };
    })
    .filter((t) => t.wallets > 0);
  return {
    ...b,
    tracked: b.tracked.filter((r) => keep(r.address)),
    active: b.active.map((r) => (r.tracked && !keep(r.address) ? { ...r, tracked: false } : r)),
    buying,
    trackedCount: ok.size,
  };
}

/** Tracked wallets that hold or recently traded one token. */
export async function tokenWalletsFor(chainKey: string, token: string): Promise<TokenWallets> {
  const cfg = clientsFor(chainKey).cfg;
  const addr = getAddress(token);
  const s = await cached(cfg.key);
  const rows = s.byToken.get(addr.toLowerCase()) ?? [];
  const ok = await stillSharing([...new Set([...rows.map((r) => r.address), ...s.board.tracked.map((r) => r.address)])]);
  return {
    chain: cfg.key,
    token: addr,
    rows: rows.filter((r) => ok.has(r.address.toLowerCase())),
    tracked: ok.size,
    resolved: s.board.resolved,
  };
}
