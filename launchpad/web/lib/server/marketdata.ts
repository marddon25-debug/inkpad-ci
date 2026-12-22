import "server-only";
import { isV4Hook, v4Reserves, v4VenueOf } from "./padV4Venue";
import { getAddress, type Address } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { platformAddresses } from "./padWiring";
import { platformHolderAddresses } from "./platformHolders";
import { quoteAssetUsdInfo } from "./prices";
import { getToken, getTrades, tradesUnread as tapeUnread } from "./read";
import { withRemoteFills } from "./remoteFills";
import { multichainHomeSummary } from "./multichainHome";
import { swrCache, MULTICALL3 } from "./cache";
import { evmHolders } from "./evmHolders";
import { inkHeld, inkPlatformHolders } from "../inkpad/server/heldBy";
import { isUnread, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES } from "../unread";
import { holderIndexPending } from "../holderIndex";

// Trading-view market data for a token: holders, holder wallet-age, liquidity, mcap, and
// 24h volume/txns - everything a chart page needs beyond the price. Holders + wallet age
// come from Blockscout (keyless: token holders API + first-tx per wallet); liquidity from
// on-chain pool balances; volume/change from the decoded trade history. All USD-converted.
export interface MarketData {
  priceBase: number;
  priceUsd: number;
  quoteUsd: number; // USD value of one quote unit (for client-side conversions, e.g. the chart)
  quoteSymbol: string;
  mcapUsd: number;
  liquidityUsd: number;
  liquidityBase: number;
  // EVERY USD FIGURE ABOVE AND BELOW IS `<base figure> * quoteUsd`, so each one rests on TWO
  // reads and can lose either. The base figures are published alongside so a surface whose
  // USD reference did not read can print what it DID read - the same fallback `TokenCard`
  // already makes ("Market cap 45.058 WBNB") - instead of a dash or a laundered dollar sign.
  mcapBase: number;
  volume24hBase: number;
  holders: number; // total holder count (Blockscout)
  avgHolderAgeDays: number; // avg wallet age of the sampled top holders (0 = unknown)
  youngHolderPct: number; // share of sampled holders whose wallet is < 7 days old (bot/fresh signal)
  topHolderPct: number; // largest non-system holder as % of supply
  volume24hUsd: number;
  txns24h: number;
  buys24h: number;
  sells24h: number;
  priceChange24hPct: number;
  sampledHolders: number;
  topHolders: { address: string; pct: number; ageDays: number }[];
  /**
   * THE SOURCES THAT DID NOT COME BACK, named, so no surface prints a default as a reading.
   *
   * Same doctrine and same vocabulary as `TokenSummary.unread` (see `lib/unread.ts`), applied
   * one layer out. It is needed here for the same reason it was needed there: every field
   * above is a NUMBER, and 0 is a legal value for all of them, so a failed source and an empty
   * book are byte-identical by the time anything renders. On BNB Chain - the only chain whose
   * graduation venue is a v2 pair, and the one this whole round is about - `lib/chains.ts`
   * configures no Blockscout, so `holders` was 0 for every launch on it. `HoldersPanel`
   * guarded on the falsy value and rendered "-"; the six-stat header on the same page called
   * `fmtCompact(0)` and rendered "0". One page, one question, two answers.
   *
   * ONLY MEASURED FAILURES GO IN HERE, never inferred ones:
   *   holders   - the chain has no holder index configured, or a call to it did not answer.
   *   liquidity - the pool balance read threw. `pool == 0` is NOT in here: a launch with no
   *               pool really does have no pool liquidity, and that is a reading.
   *   trades    - the sweep returned nothing while the LAUNCH RECORD proves it must have
   *               found something. See where it is set for exactly what that proof is; a
   *               token that genuinely has not traded is left alone.
   *   quote USD - the quote asset's USD reference came back as ./prices' fixed anchor or a
   *               cache too old to call live. This module used to import the BLIND getter,
   *               `quoteUsd`, whose own docstring says "prefer `quoteUsdInfo` anywhere the
   *               number is shown: this one cannot say where it came from" - so with
   *               CoinGecko refused, `TokenSummary.unread` carried the failure and this
   *               payload did not, and the panel printed Market cap $135.2K / Liquidity
   *               $51.7K off a hardcoded constant. The token page prefers `market.quoteUsd`
   *               over the summary's rate, so the candle chart's whole y-axis rode it too.
   *               An asset with NO reference (`usd == 0`) is not in here: that is an honest
   *               absence and the surfaces fall back to base units. See ./prices.
   */
  unread: string[];
  /** Why the holder figures are "-" when the reason is the chain, not a failed call (lib/holderIndex.ts). */
  holdersNote?: string;
}

const SUPPLY = 1_000_000_000; // fixed 1e9 supply (human units)
const DEAD = "0x000000000000000000000000000000000000dead";
const AGE_SAMPLE = 12; // how many top holders to compute wallet-age for (bounds API calls)

const balanceOfAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

// Canonical Multicall3 - same address on every chain the launchpad serves.

/** Both sides of a pool's reserves in ONE eth_call, falling back to two if Multicall3 is absent. */
async function poolReserves(c: ChainClients, quote: Address, token: Address, pool: Address): Promise<[bigint, bigint]> {
  const contracts = [
    { address: quote, abi: balanceOfAbi, functionName: "balanceOf", args: [pool] },
    { address: token, abi: balanceOfAbi, functionName: "balanceOf", args: [pool] },
  ];
  try {
    const [q, t] = await c.publicClient.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3, batchSize: 0 });
    return [q as bigint, t as bigint];
  } catch {
    // No Multicall3 (fresh local anvil) or a failed sub-call - read them directly.
    return (await Promise.all(
      contracts.map((ct) => c.publicClient.readContract(ct as any)),
    )) as [bigint, bigint];
  }
}

async function bsJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { accept: "application/json" } });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// A wallet's first on-chain activity → its "age". Never changes, so cache it hard.
// addr(lc) -> first-tx unix seconds (0 = none/unknown). A wallet's FIRST transaction is
// immutable, so entries never go stale - but the map still needs a ceiling or a long-lived
// server accumulates one entry per holder address it has ever sampled. Oldest-inserted is
// evicted first (Map preserves insertion order).
const FIRST_TX_CACHE_MAX = 5000;
const firstTxCache = new Map<string, number>();
async function firstTxTs(bs: string, addr: string): Promise<number> {
  const key = `${bs}|${addr.toLowerCase()}`; // key by CHAIN + address - first-tx differs per chain
  const hit = firstTxCache.get(key);
  if (hit !== undefined) return hit;
  const j = await bsJson(`${bs}/api?module=account&action=txlist&address=${addr}&sort=asc&page=1&offset=1`);
  if (j == null) return 0; // transient Blockscout failure - don't cache, retry next poll
  const ts = Number(j?.result?.[0]?.timeStamp) || 0;
  // Any holder has ≥1 tx (they received the token), so ts==0 is effectively always a
  // failure/empty - only cache a real resolved timestamp so a blip isn't pinned forever.
  if (ts > 0) {
    if (firstTxCache.size >= FIRST_TX_CACHE_MAX) {
      const oldest = firstTxCache.keys().next().value;
      if (oldest !== undefined) firstTxCache.delete(oldest);
    }
    firstTxCache.set(key, ts);
  }
  return ts;
}

/** The last pool-reserve reading per token: stands in for a refused read for a few minutes. */
const lastLiquidity = new Map<string, { at: number; v: number }>();
const LIQUIDITY_KEEP_MS = 5 * 60_000;

async function compute(chainKey: string, address: string): Promise<MarketData> {
  const c = clientsFor(chainKey);
  const token = getAddress(address) as Address;
  // (a multi-chain token whose registered home pool is not a launch of ours: its pool's own summary)
  const summary = (await getToken(chainKey, token)) ?? (await multichainHomeSummary(chainKey, token).catch(() => null));
  const qSym = summary?.quoteSymbol ?? c.baseSymbol;
  // `quoteUsdInfo`, NOT `quoteUsd`: the blind getter cannot say whether the rate is a market
  // reading or ./prices' fixed anchor, and every USD field in this payload is a multiple of
  // it. `qUsd > 0` is the same guard `read.ts` uses - an asset with no reference at all
  // answers 0, the surfaces show base units, and nothing failed.
  const { usd: qUsd, live: qUsdLive } = await quoteAssetUsdInfo(c.cfg.chainId, summary?.quote ?? "", qSym);
  const qUsdUnread = !qUsdLive && qUsd > 0;
  const priceBase = summary?.priceBase ?? 0;

  const empty: MarketData = {
    priceBase,
    priceUsd: priceBase * qUsd,
    quoteUsd: qUsd,
    quoteSymbol: qSym,
    mcapUsd: priceBase * SUPPLY * qUsd,
    mcapBase: priceBase * SUPPLY,
    volume24hBase: 0,
    liquidityUsd: 0,
    liquidityBase: 0,
    holders: 0,
    avgHolderAgeDays: 0,
    youngHolderPct: 0,
    topHolderPct: 0,
    volume24hUsd: 0,
    txns24h: 0,
    buys24h: 0,
    sells24h: 0,
    priceChange24hPct: 0,
    sampledHolders: 0,
    topHolders: [],
    // NOTHING was read: there is no launch record to read anything against. Every zero above
    // is a placeholder, and this is the one shape where saying so costs nothing to get right.
    unread: [UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_TRADES, ...(qUsdUnread ? [UNREAD_QUOTE_USD] : [])],
    ...(holderIndexPending(c.cfg.key) ? { holdersNote: holderIndexPending(c.cfg.key)! } : {}),
  };
  if (!summary) return empty;

  // System addresses that hold supply but aren't "investors" - exclude from holder analytics.
  const quote = summary.quote.toLowerCase();
  // Every pad's plumbing: a launch from a replaced pad holds its LP and routes its trades
  // through THAT pad's locker and router, which would otherwise rank as its biggest holders.
  const [infra, platformHeld, v4] = await Promise.all([platformAddresses(c).catch(() => [] as string[]), platformHolderAddresses(c.cfg.key).catch(() => [] as string[]), v4VenueOf(c).catch(() => null)]);
  // a v4-venue launch (lib/server/padV4Venue.ts): its pool's tokens sit in the PoolManager, which is no holder
  const v4Launch = isV4Hook(v4, summary.pool);
  const system = new Set(
    [c.addr.launchpad, c.addr.router, c.addr.locker, ...infra, ...platformHeld, c.addr.weth, summary.pool, summary.vault, token, DEAD, quote, ...(v4Launch ? [v4!.pm, v4!.venue] : [])]
      .map((a) => (a || "").toLowerCase())
      .filter(Boolean),
  );

  // ── Liquidity ──
  // A CURVE token's graduation pool is created at launch but holds NOTHING until it
  // graduates, so measuring the pool would report $0 for the token's whole pre-graduation
  // life - directly above a card saying "collected 7.9 of 8 ETH". The curve's own reserves
  // ARE its liquidity: the base collected so far, plus the token side at the curve price.
  const onCurve = summary.mode === "CURVE" && !summary.graduated;
  // A number and whether it is a READING. Kept as one value per job so the flag cannot get
  // separated from the figure it qualifies - the whole failure this field exists to stop.
  type Read<T> = { v: T; unread: boolean };
  const liqKey = `${c.cfg.key}:${token.toLowerCase()}`;
  const liquidityJob = async (): Promise<Read<number>> => {
    if (onCurve) return { v: summary.realBase * 2, unread: false }; // quote side + an equal-valued token side
    // NOT unread. A launch with no pool has no pool liquidity, and 0 is the answer.
    if (!summary.pool || summary.pool.toLowerCase() === "0x0000000000000000000000000000000000000000") return { v: 0, unread: false };
    try {
      const qDec = c.quotes.find((q) => q.address.toLowerCase() === quote)?.decimals ?? 18;
      const r = v4Launch ? await v4Reserves(c, v4!, token) : null;
      if (v4Launch && !r) return { v: 0, unread: false }; // the locked position was released: no venue liquidity
      const [qBal, tBal] = r ?? (await poolReserves(c, summary.quote as Address, token, summary.pool as Address)).map(Number);
      const v = Number(qBal) / 10 ** qDec + (Number(tBal) / 1e18) * priceBase;
      if (lastLiquidity.size > 2000) lastLiquidity.clear();
      lastLiquidity.set(liqKey, { at: Date.now(), v });
      return { v, unread: false };
    } catch {
      // The pool exists and its balances did not read. This used to publish $0, and "$0
      // liquidity" under a live chart is the loudest rug signal a page has. A reading from the
      // last few minutes stands in (Arc's public RPC refuses eth_call too once this server's
      // shared per-IP budget is spent, and every Arc card then read "Liquidity -").
      const last = lastLiquidity.get(liqKey);
      if (last && Date.now() - last.at < LIQUIDITY_KEEP_MS) return { v: last.v, unread: false };
      return { v: 0, unread: true };
    }
  };

  // ── Holders + wallet age (Blockscout) ──
  type Holders = { holders: number; avgHolderAgeDays: number; youngHolderPct: number; topHolderPct: number; sampledHolders: number; topHolders: MarketData["topHolders"] };
  const holdersJob = async (): Promise<Read<Holders>> => {
    const none: Holders = { holders: 0, avgHolderAgeDays: 0, youngHolderPct: 0, topHolderPct: 0, sampledHolders: 0, topHolders: [] };
    // Robinhood Chain / BNB Chain: no keyless holder index (lib/holderIndex.ts). Unread, never a partial count.
    if (holderIndexPending(c.cfg.key)) return { v: none, unread: true };
    // Ink: counted from the token's own transfers to the head (its explorer refuses servers). All of them or unread.
    if (c.cfg.key === "ink-mainnet") {
      const [held, cut] = await Promise.all([inkHeld(token).catch(() => null), inkPlatformHolders().catch(() => [] as string[])]);
      if (!held) return { v: none, unread: true };
      const real = held.holders.filter((h) => !system.has(h.address) && !cut.includes(h.address));
      const pct = (raw: bigint) => (Number(raw / 10n ** 12n) / 1e6 / SUPPLY) * 100;
      return { v: { ...none, holders: real.length, topHolderPct: real[0] ? pct(real[0].raw) : 0, topHolders: real.slice(0, 12).map((h) => ({ address: getAddress(h.address), pct: pct(h.raw), ageDays: 0 })) }, unread: false };
    }
    // NO HOLDER INDEX ON THIS CHAIN AT ALL - measured from the chain config, not guessed.
    // `lib/chains.ts` leaves `blockscout` unset on BNB Chain, Plasma and Stable and explains
    // why at each one. Every holder figure below is therefore unobtainable here, permanently,
    // and "0 holders" is the one thing it certainly is not.
    if (!c.blockscout) {
      // Our own Transfer sweep where the chain's index is unreachable (lib/server/evmHolders.ts):
      // only a sweep that reached the head is a holder count; until then the panel says unread.
      // (not a viewer bump: the Discover pass reads every launch's market every 25 s)
      const scan = await evmHolders(c.cfg.key, token, summary.pool, false).catch(() => null);
      if (!scan?.complete) return { v: none, unread: true };
      const real = scan.holders.filter((h) => !system.has(h.address.toLowerCase()));
      const out = { ...none, holders: real.length };
      const pct = (raw: bigint) => (Number(raw / 10n ** 12n) / 1e6 / SUPPLY) * 100;
      if (real[0]) out.topHolderPct = pct(real[0].raw);
      out.topHolders = real.slice(0, 5).map((h) => ({ address: h.address, pct: pct(h.raw), ageDays: 0 }));
      return { v: out, unread: false };
    }
    // independent endpoints - fetch them together rather than one after the other
    const [counters, hl] = await Promise.all([
      bsJson(`${c.blockscout}/api/v2/tokens/${token}/counters`),
      bsJson(`${c.blockscout}/api/v2/tokens/${token}/holders`),
    ]);
    // `bsJson` returns null ONLY on a failed fetch or a non-2xx - an empty book comes back as
    // a parsed body with no items. So this is a measurement of the transport, not of the book:
    // the count comes from `counters` and everything else from `hl`, and either one missing
    // leaves part of this panel unfounded. One entry covers them because one panel does.
    const unread = counters == null || hl == null;
    const out = { ...none };
    out.holders = Number(counters?.token_holders_count) || 0;

    const items: { address?: { hash?: string }; value?: string }[] = Array.isArray(hl?.items) ? hl.items : [];
    const all = items.map((it) => ({ address: it.address?.hash || "", bal: Number(it.value || "0") / 1e18 }));
    // Blockscout's holder COUNT includes the pool + launchpad + dead etc. Subtract the
    // system addresses we can see holding, so "Holders" reflects real wallets (never < 0).
    const systemHolding = all.filter((h) => h.address && system.has(h.address.toLowerCase()) && h.bal > 0).length;
    out.holders = Math.max(0, out.holders - systemHolding);
    // real (non-system) holders, largest first
    const real = all.filter((h) => h.address && !system.has(h.address.toLowerCase()) && h.bal > 0);
    if (real[0]) out.topHolderPct = (real[0].bal / SUPPLY) * 100;

    const sample = real.slice(0, AGE_SAMPLE);
    if (sample.length) {
      const nowS = Date.now() / 1000;
      const ages = await Promise.all(
        sample.map(async (h) => {
          const ts = await firstTxTs(c.blockscout!, h.address);
          return { ...h, ageDays: ts > 0 ? Math.max(0, (nowS - ts) / 86400) : 0, hasAge: ts > 0 };
        }),
      );
      const withAge = ages.filter((a) => a.hasAge);
      out.sampledHolders = withAge.length;
      if (withAge.length) {
        out.avgHolderAgeDays = withAge.reduce((s, a) => s + a.ageDays, 0) / withAge.length;
        out.youngHolderPct = (withAge.filter((a) => a.ageDays < 7).length / withAge.length) * 100;
      }
      out.topHolders = ages.slice(0, 5).map((a) => ({ address: getAddress(a.address), pct: (a.bal / SUPPLY) * 100, ageDays: a.ageDays }));
    }
    return { v: out, unread };
  };

  // These three touch nothing of each other's: pool reserves are eth_calls, holders are
  // Blockscout REST, the 24h stats are a decoded log scan. Running them back to back made
  // the panel's latency their SUM - the slowest single one is the honest floor.
  //
  // Holders/age is the slow one: on Blockscout-heavy chains (Monad) its REST + 12 wallet-age
  // fetches can take ~8s and dominate the whole panel. Cap it - past the deadline, return the
  // panel WITHOUT holders (marked unread, so those two stats read "-" with a reason) and let
  // the next 8s poll fill them once Blockscout's own responses are cached and warm.
  const DEADLINE_MS = 2500;
  const holdersNone: Read<Holders> = { v: { holders: 0, avgHolderAgeDays: 0, youngHolderPct: 0, topHolderPct: 0, sampledHolders: 0, topHolders: [] }, unread: true };
  const holdersBounded = () =>
    Promise.race([holdersJob(), new Promise<Read<Holders>>((r) => setTimeout(() => r(holdersNone), DEADLINE_MS))]);
  // The trade sweep is the other slow one on cold (a decoded log scan); bound it the same way,
  // so the 24h volume/txns fill on the next poll rather than making the whole panel wait.
  // (a multi-chain token: each remote fill counted once, in place of its replay - lib/server/remoteFills.ts)
  // (null = the sweep had not come back by the deadline: its trades are UNREAD, not none. Served as [] they made a
  // traded token's 24 h volume a false $0 on the board and in this read until a warm instance had the tape; measured
  // on Ink 2026-12-19, where a cold store-less sweep takes 2.4-5.8 s)
  const tradesBounded = Promise.race([getTrades(chainKey, token).then((t) => withRemoteFills(c.cfg.chainId, token, t)), new Promise<null>((r) => setTimeout(() => r(null), DEADLINE_MS))]);
  const [liq, hold, tradesRead] = await Promise.all([liquidityJob(), holdersBounded(), tradesBounded]);
  const trades = tradesRead ?? [];
  const liquidityBase = liq.v;
  const { holders, avgHolderAgeDays, youngHolderPct, topHolderPct, sampledHolders, topHolders } = hold.v;

  // THE TRADE SWEEP, AND WHAT PROVES IT DID NOT COME BACK.
  //
  // `getEventsChunked` degrades by design - a refused archive `getLogs` `break`s the loop and
  // whatever was collected is returned - so an empty result is either "nothing has traded" or
  // "the sweep failed", and the two are the same value. Guessing between them is exactly the
  // move this module is being fixed for, so this asks the LAUNCH RECORD instead, which is read
  // over eth_call and is either present or the token is not on the feed at all:
  //
  //   realBase > 0   quote has been collected on the curve, and the only way quote reaches the
  //                  curve is a buy - so a CurveTrade log exists.
  //   graduated      the curve filled, which cannot happen without buys - so they exist too,
  //                  and this still holds after `_graduate` has spent `realBase` down.
  //
  // Either one plus an empty sweep is a contradiction, and the sweep is the side that degrades.
  // A V3LP launch that nobody has traded yet satisfies neither, so it keeps its honest zero -
  // this deliberately does not try to cover the case where a PARTIAL sweep is short a few
  // trades, because nothing here can measure that, and claiming it could would be the same
  // fault in the other direction.
  // (also unread: a sweep cut off by the deadline, and one the trade read itself recorded as failed)
  const tradesUnread = tradesRead === null || (trades.length === 0 && (summary.realBase > 0 || summary.graduated || tapeUnread(chainKey, token)));

  const unread = [
    ...(hold.unread ? [UNREAD_HOLDERS] : []),
    ...(liq.unread ? [UNREAD_LIQUIDITY] : []),
    ...(tradesUnread ? [UNREAD_TRADES] : []),
    // Not a chain read, exactly the same shape: a refused fetch is served as a constant and
    // the number it produces cannot say so. It is listed LAST because it is orthogonal to
    // the three above - every one of them can have answered perfectly and every USD figure
    // here still be a multiple of a guess.
    ...(qUsdUnread ? [UNREAD_QUOTE_USD] : []),
  ];

  // ── 24h volume / txns / buys / sells / price change (from the decoded trade history) ──
  const now = Date.now() / 1000;
  const cutoff = now - 86400;
  const last24 = trades.filter((t) => t.time >= cutoff);
  const volume24hBase = last24.reduce((s, t) => s + t.baseAmount, 0);
  const buys24h = last24.filter((t) => t.side === "buy").length;
  const sells24h = last24.filter((t) => t.side === "sell").length;
  let priceChange24hPct = 0;
  if (trades.length) {
    const priceNow = trades[trades.length - 1].priceBase || priceBase;
    const before = [...trades].reverse().find((t) => t.time < cutoff);
    const ref = before?.priceBase ?? trades[0].priceBase;
    if (ref > 0) priceChange24hPct = ((priceNow - ref) / ref) * 100;
  }

  return {
    priceBase,
    priceUsd: priceBase * qUsd,
    quoteUsd: qUsd,
    quoteSymbol: qSym,
    mcapUsd: priceBase * SUPPLY * qUsd,
    mcapBase: priceBase * SUPPLY,
    volume24hBase,
    liquidityUsd: liquidityBase * qUsd,
    liquidityBase,
    holders,
    avgHolderAgeDays,
    youngHolderPct,
    topHolderPct,
    volume24hUsd: volume24hBase * qUsd,
    txns24h: last24.length,
    buys24h,
    sells24h,
    priceChange24hPct,
    sampledHolders,
    topHolders,
    unread,
    ...(holderIndexPending(c.cfg.key) ? { holdersNote: holderIndexPending(c.cfg.key)! } : {}),
  };
}

// SWR cache - the market panel polls every ~8s but holder/age lookups are expensive. KV-backed
// so a cold serverless instance (or the trending rail's per-token fan-out) serves the last
// snapshot instantly instead of re-running the Blockscout/holder/getTrades scan per token.
const cached = swrCache<[string, string], MarketData>(
  (_key, chainKey, address) => compute(chainKey, address),
  { fresh: 15_000, stale: 120_000, max: 500, weak: (d) => marketUnread(d as MarketData), kv: { key: (k) => `md:v1:${k}`, maxAgeMs: 180_000 } },
);

/** Whether a figure of this answer did not read (holders, liquidity, trades, or the dollar price under all of them). Such an
 *  answer is served, with its "-", and forgotten at once: kept like a whole one, a single slow read showed "-" for minutes. */
export const marketUnread = (m: MarketData | null | undefined): boolean => isUnread(m, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_TRADES, UNREAD_QUOTE_USD);

export async function marketData(chainKey: string, address: string): Promise<MarketData> {
  // An Arc v4-launcher token's pool sits in the PoolManager behind its hook: the generic read below sees an empty hook,
  // so the board, trending and token stats showed $0 liquidity and wrong holders while the token page (which asked
  // arcLauncherMarket first) was right (audit 2026-11-02 r3-chain-2). Every caller now gets the token page's numbers.
  // Lazy import: arcLauncherRead's own imports reach back here.
  if (chainKey === "arc-mainnet") {
    const { arcLauncherMarket } = await import("./arcLauncherRead");
    const arc = await arcLauncherMarket(address).catch(() => null);
    if (arc) return arc;
  }
  const c = clientsFor(chainKey);
  return cached(`${c.cfg.key}:${address.toLowerCase()}`, chainKey, address);
}
