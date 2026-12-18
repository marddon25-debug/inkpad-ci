import "server-only";
import { zeroAddress, type Address } from "viem";
import { clientsFor } from "./client";
import { marketData } from "./marketdata";
import { getTrades, type TokenSummary } from "./read";
import { isArcLauncherToken, arcLauncherMarket, arcLauncherTrades } from "./arcLauncherRead";
import { elysiumLiquidityHype } from "./elysiumLiquidity";
import { launchMeta } from "./board";
import { launchBlockOf } from "./launchBlock";
import { mapLimited, swrCache, MULTICALL3 } from "./cache";
import { moveHolders, moveNativeUsd, moveTrades } from "./moveRead";
import { getLaunch, type StarknetLaunch } from "./starknet/launches";
import { launchMarket } from "./starknet/tape";
import { scanHolders } from "./starknet/tokens";
import { feeConfig } from "./starknet/fees";
import { marketsAnswer, tradesAnswer } from "./stellar/history";
import { NEAR_CHAINS, STELLAR_CHAINS, geckoTerminalNetwork } from "../chains";
import { EKUBO } from "../starknet/constants";
import { launchPairOf } from "../starknet/launchPairs";
import { V2 } from "../starknet/v2";
import { fetchTradeHistory, mergeTrades, tradesFromRing } from "../near/events";
import { readRecentTrades } from "../near/padNear";
import { UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES } from "../unread";
import { pairLogo } from "../pairLogos";
import { canonical, devSoldFrom, launchMcapFrom, tapeWindow, SUPPLY, type TapeTrade, type TokenStats } from "../tokenStats";
import { devSet } from "../devWallets";
import { devWalletsFor, evmDevWallets, starknetLinked } from "./devWallets";

/**
 * The token-card statistics for one launch, from each network's OWN data path:
 *
 *   EVM       pad events (CurveTrade / pool Swap, lib/server/read.ts getTrades) + Blockscout
 *             holders + on-chain pool reserves (lib/server/marketdata.ts) + the launch tx
 *   Starknet  Ekubo Swapped events off our token's transfers (starknet/tape.ts) + a Transfer
 *             scan for holders (starknet/tokens.ts) + the launches registry (allocations)
 *   Sui/Aptos the Move feed's trade history and holder index (moveRead.ts)
 *   NEAR      FastNEAR's indexed transactions merged with the market's recent_trades ring
 *   Stellar   the pad's KV-indexed trade history and its market record
 *
 * Every figure that did not read is null with a reason (lib/tokenStats.ts); nothing is a default.
 *
 * DEV SOLD: the creator plus every wallet the creator funded IN THE LAUNCH TRANSACTION (bundle legs
 * and allocations - the recipients of the token's transfers in that tx, minus the pad's own
 * plumbing and the platform's fee wallets). Any sell on the tape whose trader is one of them is a
 * dev sell. The tape's trader is the transaction sender on a pool sell (read.ts resolves it), so a
 * sell through any router or aggregator still counts. Limitation, stated in the UI: tokens a dev
 * wallet first sends to a fresh wallet and sells from there are not followed.
 */

export type Family = "evm" | "move" | "starknet" | "near" | "stellar";
export interface StatsTarget {
  chain: string;
  family: Family;
  token: TokenSummary;
}

const balanceOfAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
const nowSec = () => Math.floor(Date.now() / 1000);

/** `p`, or null when it rejects or takes longer than `ms` (it keeps running; its caches fill). */
export function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch(() => null),
    new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); (timer as { unref?: () => void })?.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

function blank(t: TokenSummary, source: string, pair: TokenStats["pair"], why: TokenStats["why"] = {}): TokenStats {
  return {
    at: Date.now(), source, quoteUsd: null, quoteSymbol: t.quoteSymbol, pair,
    liquidityUsd: null, liquidityBase: null, volume24hUsd: null, volume24hBase: null, vol1hUsd: null, vol1hBase: null,
    buys24h: null, sells24h: null, buyers24h: null, newBuyers6h: null, lastTradeAt: null,
    holders: null, topHolderPct: null, devHoldsBps: null, devSold: null, devWallets: 1,
    createdAt: t.createdAt > 0 ? t.createdAt : null, why,
  };
}

/** Fill the tape-derived fields of `s` from a tape that READ. `complete` = the tape is the whole
 *  history (false: the newest N only). */
function applyTape(s: TokenStats, trades: TapeTrade[], dev: Set<string>, complete: boolean) {
  const now = nowSec();
  const w = tapeWindow(trades, now);
  const oldest = trades.reduce((m, t) => (t.time > 0 && t.time < m ? t.time : m), Infinity);
  // A partial tape whose oldest trade is inside the window under-counts it: a lower bound.
  const partial24 = !complete && oldest > now - 86_400;
  s.volume24hBase = w.volume24hBase;
  s.vol1hBase = w.vol1hBase;
  s.buys24h = w.buys24h;
  s.sells24h = w.sells24h;
  s.buyers24h = w.buyers24h;
  s.lastTradeAt = w.lastTradeAt;
  if (partial24) s.volumePartial = true;
  // A first buy can only be called "first" against the whole history.
  if (complete) s.newBuyers6h = w.newBuyers6h;
  else s.why.buyers = "Only the newest trades were read, so a wallet's first buy cannot be told apart from a repeat buy.";
  if (s.quoteUsd !== null) {
    s.volume24hUsd = w.volume24hBase * s.quoteUsd;
    s.vol1hUsd = w.vol1hBase * s.quoteUsd;
  }
  // Launch market cap from the first fill - only off the whole history.
  if (complete) {
    const lm = launchMcapFrom(trades);
    s.launchMcapBase = lm;
    s.launchMcapUsd = lm !== null && s.quoteUsd !== null ? lm * s.quoteUsd : null;
  }
  const sold = devSoldFrom(trades, dev);
  // A partial tape that shows no dev sell has not shown that the dev never sold.
  if (complete || sold.tokens > 0) s.devSold = sold;
  else s.why.devSold = "Only the newest trades were read and none of them is a dev sell; older history was not checked.";
}

function tradesUnreadWhy(s: TokenStats, reason: string) {
  s.why.volume = reason;
  s.why.txns = reason;
  s.why.devSold = reason;
  s.why.buyers = reason;
}

// ─── EVM ─────────────────────────────────────────────────────────────────────────────────────
/** GeckoTerminal's view of a launch's pool: the fallback when this server cannot read the tape
 *  itself (BNB Chain has no Blockscout and its public RPC refuses historical getLogs). Its h24
 *  volume and buy/sell counts and the pool's creation time; cached a minute per token, and only
 *  asked when the on-chain path failed (GT's keyless quota is ~30 calls a minute). */
type GtPool = { createdAt: number; volume24hUsd: number; vol1hUsd: number; buys: number; sells: number; buyers: number; reserveUsd: number };
const gtCache = new Map<string, { at: number; v: GtPool | null }>();
async function gtPool(chainId: number, token: string, pool: string): Promise<GtPool | null> {
  const net = geckoTerminalNetwork(chainId);
  if (!net) return null;
  const key = `${net}:${token.toLowerCase()}`;
  const hit = gtCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  let v: GtPool | null = null;
  try {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${token}/pools?page=1`, {
      headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(6000),
    });
    if (r.ok) {
      type A = { address?: string; pool_created_at?: string; reserve_in_usd?: string; volume_usd?: { h24?: string; h1?: string }; transactions?: { h24?: { buys?: number; sells?: number; buyers?: number } } };
      const j = (await r.json()) as { data?: { attributes?: A }[] };
      const rows = (j.data ?? []).map((d) => d.attributes ?? {});
      const a = rows.find((x) => String(x.address ?? "").toLowerCase() === pool.toLowerCase()) ?? rows[0];
      if (a) {
        v = {
          createdAt: Math.floor(Date.parse(String(a.pool_created_at ?? "")) / 1000) || 0,
          volume24hUsd: Number(a.volume_usd?.h24 ?? NaN), vol1hUsd: Number(a.volume_usd?.h1 ?? NaN),
          buys: Number(a.transactions?.h24?.buys ?? NaN), sells: Number(a.transactions?.h24?.sells ?? NaN), buyers: Number(a.transactions?.h24?.buyers ?? NaN),
          reserveUsd: Number(a.reserve_in_usd ?? NaN),
        };
        if (![v.volume24hUsd, v.buys, v.sells].every(Number.isFinite)) v = null;
      }
    }
  } catch { /* unread */ }
  gtCache.set(key, { at: Date.now(), v });
  if (gtCache.size > 1000) gtCache.delete(gtCache.keys().next().value!);
  return v;
}

async function evmStats(chainKey: string, t: TokenSummary, launchTx?: string): Promise<TokenStats> {
  const c = clientsFor(chainKey);
  const pairAddr = t.quote && t.quote !== zeroAddress ? t.quote : "";
  const s = blank(t, c.blockscout ? "Pad events, pool reserves and Blockscout holders" : "Pad events and pool reserves", {
    symbol: t.quoteSymbol, address: pairAddr, logo: pairLogo(t.quoteSymbol),
  });
  // Each read on its own budget: a slow one is reported unread for this pass and keeps running
  // behind it (every one of them is cached), so the next pass picks it up instead of the whole
  // card waiting on the slowest RPC.
  // Arc v4 launcher tokens trade on the v4 venue, which neither the pad readers nor GeckoTerminal
  // see — Discover showed them as $0 liquidity / $0 volume / 0 trades. Read them ON-CHAIN instead:
  // pool liquidity from the PoolManager, volume + buys/sells from the pool's own Swap logs.
  const v4 = chainKey === "arc-mainnet" && (await within(isArcLauncherToken(t.address), 6_000)) === true;
  const [md, tape, devw, elysLiq] = await Promise.all([
    within(v4 ? arcLauncherMarket(t.address) : marketData(chainKey, t.address), 12_000),
    within(v4 ? arcLauncherTrades(t.address) : getTrades(chainKey, t.address), 12_000),
    within(evmDevWallets(chainKey, t, launchTx), 12_000),
    chainKey === "elysium-mainnet" ? within(elysiumLiquidityHype(t.address), 6_000) : Promise.resolve(null),
  ]);
  if (v4) s.source = "On-chain: the v4 pool's liquidity and Swap logs, token transfers for holders";

  // The quote's USD reference: only a LIVE one prices a figure in dollars.
  const qUsdLive = !!md && md.quoteUsd > 0 && !md.unread.includes(UNREAD_QUOTE_USD);
  s.quoteUsd = qUsdLive ? md!.quoteUsd : null;

  // Liquidity + holders, off the market payload, each only when its own source answered.
  if (md && !md.unread.includes(UNREAD_LIQUIDITY)) {
    s.liquidityBase = md.liquidityBase;
    s.liquidityUsd = s.quoteUsd !== null ? md.liquidityBase * s.quoteUsd : null;
  } else s.why.liquidity = "The pool's reserves did not read just now.";
  // Elysium: the figure its token page shows (every HYPE pool's real reserves, counted up to twice the HYPE side), so the
  // card and the page agree (2026-11-11 audit: card $842 = the virtual HYPE side, page $1.7K, pool holding ~0 HYPE)
  if (typeof elysLiq === "number") {
    s.liquidityBase = elysLiq;
    s.liquidityUsd = s.quoteUsd !== null ? elysLiq * s.quoteUsd : null;
    delete s.why.liquidity;
  }
  if (md && !md.unread.includes(UNREAD_HOLDERS)) {
    s.holders = md.holders;
    s.topHolderPct = md.topHolderPct;
  } else s.why.holders = c.blockscout ? "The holder index did not answer just now." : "This network has no holder index configured.";

  // Dev wallets, and one multicall for their balances plus the pool's quote balance (the proof a
  // V3 pool has traded, used below to tell an empty tape from a failed one).
  const dev = new Set([t.creator.toLowerCase(), ...(devw?.linked ?? [])]);
  s.devWallets = dev.size;
  if (!devw?.linkedRead) s.devLinkedUnread = true;
  const wallets = [...dev].filter((w) => /^0x[0-9a-f]{40}$/.test(w)).slice(0, 400);
  const hasPool = !!t.pool && t.pool !== zeroAddress && /^0x[0-9a-fA-F]{40}$/.test(t.pool) && !!pairAddr;
  let devRaw: bigint | null = null;
  let poolQuote: bigint | null = null;
  try {
    const contracts = [
      ...wallets.map((w) => ({ address: t.address as Address, abi: balanceOfAbi, functionName: "balanceOf" as const, args: [w as Address] })),
      ...(hasPool ? [{ address: pairAddr as Address, abi: balanceOfAbi, functionName: "balanceOf" as const, args: [t.pool as Address] }] : []),
    ];
    // One retry after a pause: Arc's public RPC refuses eth_call too once the server's per-IP
    // budget is spent (measured 2026-10-17), and every Arc card then said "Dev -".
    const read = () => c.publicClient.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 0 });
    const res = await read().catch(async () => {
      await new Promise((r) => setTimeout(r, 700));
      return read();
    });
    const bal = res.slice(0, wallets.length);
    if (bal.every((r) => r.status === "success")) devRaw = bal.reduce((sum, r) => sum + (r.result as bigint), 0n);
    if (hasPool && res[wallets.length]?.status === "success") poolQuote = res[wallets.length].result as bigint;
  } catch { /* unread below */ }
  if (devRaw !== null) s.devHoldsBps = Number((devRaw * 10_000n) / (BigInt(SUPPLY) * 10n ** 18n));
  else s.why.devHolds = "The dev wallets' balances did not read just now.";

  // The tape. getTrades serves its last good scan on failure and [] when it never had one, so an
  // EMPTY tape is only believed when the launch record says nothing can have traded: no quote
  // collected on the curve, not graduated, and - for a single-sided V3 launch, whose position
  // opens holding the token only - no quote in the pool (quote there came from a buy). A V2 pair
  // is seeded with quote at launch, so its balance proves nothing either way.
  const v3Bought = t.mode === "V3LP" && poolQuote !== null && poolQuote > 0n;
  const tapeUnread =
    tape === null ||
    (tape.length === 0 && (t.realBase > 0 || t.graduated || v3Bought || (md?.unread.includes(UNREAD_TRADES) ?? false)));
  const gt = tapeUnread || !s.createdAt ? await gtPool(c.cfg.chainId, t.address, t.pool).catch(() => null) : null;
  if (tapeUnread && gt) {
    // The counts and volume are GeckoTerminal's; dev sells need traders, which it does not give
    // for the whole history, so "Dev sold" stays unknown rather than clean.
    s.source = `${s.source}; 24h volume and trades from GeckoTerminal`;
    s.volume24hUsd = gt.volume24hUsd;
    s.vol1hUsd = Number.isFinite(gt.vol1hUsd) ? gt.vol1hUsd : null;
    if (s.quoteUsd) {
      s.volume24hBase = gt.volume24hUsd / s.quoteUsd;
      s.vol1hBase = s.vol1hUsd !== null ? s.vol1hUsd / s.quoteUsd : null;
    }
    s.buys24h = gt.buys;
    s.sells24h = gt.sells;
    s.buyers24h = Number.isFinite(gt.buyers) ? gt.buyers : null;
    s.why.devSold = "This server could not read the token's trade history, so dev sells could not be checked.";
    s.why.buyers = "First-time buyers need the full trade history, which did not read.";
    if (gt.buys + gt.sells === 0) s.lastTradeAt = null;
  } else if (tapeUnread) tradesUnreadWhy(s, "This token's trade history did not read just now.");
  else {
    applyTape(
      s,
      tape!.map((x) => ({ time: x.time, side: x.side, base: x.baseAmount, tokens: x.tokenAmount, trader: x.trader })),
      dev,
      true,
    );
  }
  if (!s.createdAt) {
    const at =
      (await launchMeta(chainKey, [t], { wait: false }).catch(() => null))?.launched.get(t.address.toLowerCase()) ??
      (await within(launchBlockOf(chainKey, t.address), 6_000))?.time ??
      // The launch pool's creation on GeckoTerminal: the pad creates it in the launch transaction.
      (gt?.createdAt || undefined);
    if (at) s.createdAt = at;
    else s.why.age = "This pad does not record a launch time and the launch event could not be read.";
  }
  return s;
}

// ─── Starknet ────────────────────────────────────────────────────────────────────────────────

const STARKNET_TAPE = 150;

async function starknetStats(t: TokenSummary): Promise<TokenStats> {
  return starknetStatsOf(t, await getLaunch(t.address));
}

/** Starknet stats off a launch record (exported for scripts/verification). */
export async function starknetStatsOf(t: TokenSummary, l: StarknetLaunch | null): Promise<TokenStats> {
  const q = l ? launchPairOf(l.quote) : undefined;
  const s = blank(t, "Ekubo swaps and token transfers on Starknet", { symbol: q?.symbol ?? t.quoteSymbol, address: q?.address ?? "", logo: pairLogo(q?.symbol ?? t.quoteSymbol) });
  if (!l) {
    for (const k of ["liquidity", "volume", "txns", "holders", "devHolds", "devSold"] as const) s.why[k] = "This launch is not in STARKPad's registry (a curve launch, read on its own page).";
    return s;
  }
  s.createdAt = l.createdAt ? Math.floor(l.createdAt / (l.createdAt > 1e12 ? 1000 : 1)) : s.createdAt;
  const fee = feeConfig().starknet;
  // Dev = the creator + every non-fee allocation the launch made (lib/server/devWallets.ts).
  const dev = devSet({ creator: l.creator, linked: starknetLinked(l) });
  s.devWallets = dev.size;
  const [m, holders] = await Promise.all([
    launchMarket(l, STARKNET_TAPE).catch(() => null),
    holdersCache(l.token, l.block).catch(() => null),
  ]);
  if (m) {
    s.quoteUsd = m.quoteUsd > 0 ? m.quoteUsd : null;
    // The same honest figure the STARKPad page shows (market.ts honestLiquidity): a one-sided
    // position counts its token side only up to the quote side it could actually be sold into.
    s.liquidityBase = m.reserves.quote > 0 || m.reserves.token > 0 ? Math.max(0, Math.min(m.reserves.quote + m.reserves.token * m.priceQuote, 2 * m.reserves.quote)) : null;
    s.liquidityUsd = s.liquidityBase !== null && s.quoteUsd !== null ? m.liquidityUsd : null;
    if (s.liquidityBase === null) s.why.liquidity = "The locked position's reserves did not read just now.";
    applyTape(
      s,
      m.trades.filter((x) => !x.pending).map((x) => ({ time: x.time, side: x.side, base: x.quoteAmount, tokens: x.tokenAmount, trader: x.trader })),
      dev,
      m.swaps < STARKNET_TAPE,
    );
  } else {
    s.why.liquidity = "The pool did not read just now.";
    tradesUnreadWhy(s, "The swap history did not read just now.");
  }
  if (holders && holders.complete) {
    const supply = Number(BigInt(l.supply)) / 1e18 || SUPPLY;
    const system = new Set([EKUBO.core, EKUBO.positions, l.locker ?? "", fee, V2.platformRecipient, "0x0"].filter(Boolean).map(canonical));
    let devRaw = 0n;
    let top = 0n;
    let count = 0;
    for (const h of holders.holders) {
      const raw = BigInt(h.raw);
      if (raw <= 0n) continue;
      const a = canonical(h.address);
      if (dev.has(a)) devRaw += raw;
      if (system.has(a)) continue;
      count++;
      if (!dev.has(a) && raw > top) top = raw;
    }
    s.holders = count;
    s.devHoldsBps = Math.round((Number(devRaw) / 1e18 / supply) * 10_000);
    s.topHolderPct = (Number(top) / 1e18 / supply) * 100;
  } else {
    const why = holders ? "The transfer scan stopped before the chain head, so balances are incomplete." : "The holder scan did not answer just now.";
    s.why.holders = why;
    s.why.devHolds = why;
  }
  return s;
}

const snHolders = swrCache<[string, number], Awaited<ReturnType<typeof scanHolders>>>(
  (_k, token, block) => scanHolders(token, block),
  { fresh: 120_000, stale: 600_000, max: 300, serveStaleOnError: true },
);
const holdersCache = (token: string, block: number) => snHolders(token.toLowerCase(), token, block);

// ─── Sui / Aptos ────────────────────────────────────────────────────────────────────────────

async function moveStats(chainKey: string, t: TokenSummary): Promise<TokenStats> {
  const s = blank(t, "The Move launchpad's trade history and holder index", { symbol: t.quoteSymbol, address: "", logo: pairLogo(t.quoteSymbol) });
  const [usd, tape, holders, devs] = await Promise.all([
    moveNativeUsd(chainKey).catch(() => ({ usd: 0, live: false })),
    moveTrades(chainKey, t.address).catch(() => null),
    moveHolders(chainKey, t.address).catch(() => null),
    // creator + the wallets its own buys funded (Sui bundles); bounded so a slow scan never blanks the card
    within(devWalletsFor(chainKey, t.address, t), 6_000).catch(() => null),
  ]);
  s.quoteUsd = usd.live && usd.usd > 0 ? usd.usd : null;
  // Curve: the quote collected plus an equal-valued token side; graduated: the pool's quote
  // reserve doubled (a constant-product pool holds equal value on both sides at its own price).
  s.liquidityBase = t.realBase > 0 ? t.realBase * 2 : 0;
  s.liquidityUsd = s.quoteUsd !== null ? s.liquidityBase * s.quoteUsd : null;
  s.devLinkedUnread = !devs?.linkedRead;
  const dev = new Set([canonical(t.creator), ...(devs?.linked ?? []).map(canonical)]);
  if (tape) applyTape(s, tape.map((x) => ({ time: x.time, side: x.side, base: x.baseAmount, tokens: x.tokenAmount, trader: x.trader })), dev, true);
  else tradesUnreadWhy(s, "The trade history did not read just now.");
  if (holders && holders.status === "ok") {
    s.holders = holders.count;
    const top = holders.top.filter((h) => canonical(h.address) !== canonical(t.address));
    const mine = top.filter((h) => dev.has(canonical(h.address)));
    const others = top.filter((h) => !dev.has(canonical(h.address)));
    s.topHolderPct = others[0]?.pct ?? (holders.capped ? null : 0);
    if (mine.length) s.devHoldsBps = Math.round(mine.reduce((a, h) => a + h.pct, 0) * 100);
    else if (!holders.capped && top.length < 20) s.devHoldsBps = 0;
    else s.why.devHolds = `The creator is not among the ${top.length} largest holders (each holds at least ${(top[top.length - 1]?.pct ?? 0).toFixed(2)}%).`;
  } else {
    s.why.holders = holders?.reason ?? "The holder index did not answer just now.";
    s.why.devHolds = s.why.holders;
  }
  return s;
}

// ─── NEAR ───────────────────────────────────────────────────────────────────────────────────

async function nearStats(chainKey: string, t: TokenSummary): Promise<TokenStats> {
  const cfg = NEAR_CHAINS.find((c) => c.key === chainKey);
  const s = blank(t, "FastNEAR indexed transactions and the market's recent trades", { symbol: "NEAR", address: "", logo: pairLogo("NEAR") });
  s.why.liquidity = "NEAR's market feed does not report pool reserves.";
  s.why.holders = "NEAR markets have no holder index here.";
  s.why.devHolds = s.why.holders;
  s.devLinkedUnread = true;
  if (!cfg) return s;
  const [hist, ring] = await Promise.allSettled([fetchTradeHistory(cfg, t.address, { maxTxs: 400, timeoutMs: 8000 }), readRecentTrades(cfg, t.address, 32)]);
  if (hist.status === "rejected" && ring.status === "rejected") {
    tradesUnreadWhy(s, "Neither the indexer nor the market's trade ring answered.");
    return s;
  }
  const trades = mergeTrades(hist.status === "fulfilled" ? hist.value.trades : [], ring.status === "fulfilled" ? tradesFromRing(t.address, ring.value) : []);
  applyTape(
    s,
    trades.map((x) => ({ time: Math.floor(x.tsMs / 1000), side: x.isBuy ? "buy" : "sell", base: Number(x.near) / 1e24, tokens: Number(x.tokens) / 1e6, trader: x.trader })),
    new Set([canonical(t.creator)]),
    hist.status === "fulfilled" && hist.value.complete,
  );
  return s;
}

// ─── Stellar ────────────────────────────────────────────────────────────────────────────────

async function stellarStats(chainKey: string, t: TokenSummary): Promise<TokenStats> {
  const cfg = STELLAR_CHAINS.find((c) => c.key === chainKey);
  const s = blank(t, "The pad's indexed trade history on Stellar", { symbol: "XLM", address: "", logo: pairLogo("XLM") });
  s.why.holders = "Holder counts are not read for the cards on Stellar.";
  s.why.devHolds = s.why.holders;
  s.devLinkedUnread = true;
  if (!cfg) return s;
  const [trades, markets] = await Promise.all([
    tradesAnswer(cfg, t.address).catch(() => null),
    (marketsAnswer(cfg, 50) as Promise<{ markets: { market: { token: string; graduated: boolean; realXlm: string; poolXlm: string } }[] }>).catch(() => null),
  ]);
  const mk = markets?.markets.find((m) => m.market.token === t.address)?.market;
  if (mk) s.liquidityBase = (Number(mk.graduated ? mk.poolXlm : mk.realXlm) / 1e7) * 2;
  else s.why.liquidity = "The market record did not read just now.";
  if (trades) {
    applyTape(
      s,
      trades.trades.map((x) => ({ time: x.ts > 1e12 ? Math.floor(x.ts / 1000) : x.ts, side: x.isBuy ? "buy" : "sell", base: Number(x.xlm) / 1e7, tokens: Number(x.tokens) / 1e7, trader: x.trader })),
      new Set([canonical(t.creator)]),
      !!trades.complete,
    );
  } else tradesUnreadWhy(s, "The trade history store did not answer just now.");
  return s;
}

// ─── shared cache ───────────────────────────────────────────────────────────────────────────

async function compute(target: StatsTarget, launchTx?: string): Promise<TokenStats> {
  const { chain, family, token } = target;
  if (family === "evm") return evmStats(chain, token, launchTx);
  if (family === "starknet") return starknetStats(token);
  if (family === "move") return moveStats(chain, token);
  if (family === "near") return nearStats(chain, token);
  return stellarStats(chain, token);
}

// One entry per token, shared by the discover pass and the token page so a card and its page can
// never disagree. Served stale-while-revalidate; a failed refresh keeps the last good figures.
const cached = swrCache<[StatsTarget, string | undefined], TokenStats>((_k, target, launchTx) => compute(target, launchTx), {
  fresh: 30_000,
  stale: 600_000,
  max: 2000,
  serveStaleOnError: true,
});

const keyOf = (chain: string, address: string) => `${chain}:${address.toLowerCase()}`;

/** One token's stats (the token page). */
export async function tokenStats(target: StatsTarget): Promise<TokenStats> {
  let launchTx: string | undefined;
  if (target.family === "evm") {
    const meta = await launchMeta(target.chain, [target.token]).catch(() => null);
    launchTx = meta?.launchTx.get(target.token.address.toLowerCase());
    const at = meta?.launched.get(target.token.address.toLowerCase());
    if (!target.token.createdAt && at) target = { ...target, token: { ...target.token, createdAt: at } };
  }
  return cached(keyOf(target.chain, target.token.address), target, launchTx);
}

// ─── the discover pass ──────────────────────────────────────────────────────────────────────
// Background and bounded, like the board's enrichment: the feed is served from the last COMPLETED
// pass, and a token not in it yet renders "–" ("reading"), never a zero. One pass at a time.

const PASS_TTL = 25_000;
const PASS_MAX = 240; // every launch today (27); a ceiling, not a target
const COLD_WAIT_MS = 4_500;
const pass: { at: number; by: Map<string, TokenStats>; job: Promise<void> | null; cold: boolean } = { at: 0, by: new Map(), job: null, cold: true };

const PER_TOKEN_MS = 25_000;

/** Each token lands in the served map AS SOON AS it is read, so one slow network never holds the
 *  whole feed at "–"; a token that times out keeps its previous figures. Tokens no longer on the
 *  feed are dropped at the end of the pass, which keeps the map bounded by the feed. */
async function runPass(targets: StatsTarget[], launchTxs: Map<string, string>): Promise<void> {
  const keep = new Set<string>();
  await mapLimited(targets, 6, async (t) => {
    const k = keyOf(t.chain, t.token.address);
    keep.add(k);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const v = await Promise.race([
        cached(k, t, launchTxs.get(k)),
        new Promise<null>((r) => { timer = setTimeout(() => r(null), PER_TOKEN_MS); }),
      ]);
      if (v) pass.by.set(k, v);
    } catch {
      /* keep the previous figures, if any */
    } finally {
      clearTimeout(timer);
    }
  });
  for (const k of [...pass.by.keys()]) if (!keep.has(k)) pass.by.delete(k);
  pass.at = Date.now();
}

/** The stats read so far for these tokens (kicking a new pass when it is stale). The very
 *  first call waits briefly for the first pass so a cold feed is not all dashes. */
export async function statsForFeed(targets: StatsTarget[], launchTxs: Map<string, string>): Promise<Map<string, TokenStats>> {
  if (!pass.job && Date.now() - pass.at >= PASS_TTL) {
    const job = runPass(targets.slice(0, PASS_MAX), launchTxs);
    pass.job = job;
    void job.catch(() => {}).finally(() => {
      if (pass.job === job) pass.job = null;
      pass.cold = false;
    });
  }
  if (pass.cold && pass.job) {
    await Promise.race([pass.job.catch(() => {}), new Promise<void>((r) => { const id = setTimeout(r, COLD_WAIT_MS); (id as { unref?: () => void })?.unref?.(); })]);
  }
  return pass.by;
}

export const statsKey = keyOf;
