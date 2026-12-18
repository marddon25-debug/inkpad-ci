import "server-only";
import { LruMap } from "@/lib/lruMap";
import { realTrader } from "@/lib/starknet/realTrader";
import { EKUBO } from "../../starknet/constants";
import { launchPairOf } from "../../starknet/launchPairs";
import { fromU256, hexFelt, sameAddress } from "../../starknet/encode";
import { poolKeyFelts, positionAmounts } from "../../starknet/ekubo";
import { selector, snCall, snRpc, starknetNodes } from "./rpc";
import { quoteUsd } from "./prices";
import type { StarknetLaunch } from "./launches";
import { batch as marketBatch, coreTxs, honestLiquidity } from "./market";

/**
 * The market of an UniPad launch read straight from Starknet, for the minutes (or days) before
 * Dexscreener and GeckoTerminal index a new pool: the trades from Ekubo's Swapped events
 * (exact token and quote amounts, the signer as the trader), the price from the pool, and the
 * pool's reserves from the locked position itself.
 */
export interface LaunchTrade {
  time: number;
  side: "buy" | "sell";
  priceUsd: number;
  tokenAmount: number;
  quoteAmount: number;
  valueUsd: number;
  trader: string;
  txHash: string;
  /** The Ekubo pool it traded in (market.ts): the chart draws the main pool only, since a tiny
   *  side pool's fills can be priced far from the market. */
  pool?: string;
  /** In the block the sequencer is still building (market.ts): shown at once, not yet accepted. */
  pending?: boolean;
  /** The main pool's price right after this trade (Ekubo's sqrt_ratio_after), in USD: what
   *  GeckoTerminal / DexScreener draw candles from. A $1.6K buy averaged 5.45e-5 but left the pool
   *  at 6.20e-5 (GT's close 6.14e-5). The chart uses it; the trade list keeps the price paid. */
  priceAfterUsd?: number;
  /** A trade in a pool other than the price pool: that pool's own price right after it, in USD (market.ts). Candles of
   *  a real side pool use it (lib/starknet/poolSet.ts chartFills); the header and the live price never do. */
  poolAfterUsd?: number;
  /** The relayer / router / pool the trade went through (lib/starknet/realTrader.ts): `trader` is always the end wallet,
   *  never it. "pump.fun", "AVNU", "StarkPad router"... */
  via?: string;
}

export interface LaunchMarket {
  priceUsd: number;
  priceQuote: number;
  quoteUsd: number;
  mcapUsd: number;
  liquidityUsd: number;
  reserves: { token: number; quote: number };
  trades: LaunchTrade[];
  /** swaps read (the newest `maxTrades`) */
  swaps: number;
}

const SWAPPED = BigInt(selector("Swapped"));
const cache = new LruMap<string, { at: number; v: LaunchMarket }>(1000); // bounded, LRU (2026-12-07 perf audit)

async function batch<T>(calls: { method: string; params: unknown }[]): Promise<(T | null)[]> {
  if (!calls.length) return [];
  const url = starknetNodes()[0];
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: "2.0", id: i, ...c }))),
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json()) as { id: number; result?: T }[];
    if (!Array.isArray(j)) throw new Error("no batch");
    const out: (T | null)[] = calls.map(() => null);
    for (const x of j) out[x.id] = x.result ?? null;
    return out;
  } catch {
    // Nodes without batch support: one by one.
    return Promise.all(calls.map((c) => snRpc<T>(c.method, c.params).catch(() => null)));
  }
}

const i129v = (mag: string, sign: string) => BigInt(mag) * (BigInt(sign) ? -1n : 1n);

/** `maxTrades` 0: price, cap and the locked position only (two reads; the caller has the trades). */
export async function launchMarket(l: StarknetLaunch, maxTrades = 80): Promise<LaunchMarket> {
  const k = maxTrades ? l.token : `${l.token}:0`;
  const hit = cache.get(k) ?? (maxTrades ? undefined : cache.get(l.token));
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  const quote = launchPairOf(l.quote)!;
  const key = { ...l.pool, fee: BigInt(l.pool.fee) };
  const tokenIs0 = sameAddress(key.token0, l.token);
  const qUsd = quote.symbol === "USDC" ? 1 : await quoteUsd(quote.address, quote.decimals);

  // Price: the pool's sqrt ratio (X128) -> token1 per token0 in raw units.
  const pp = await snCall(EKUBO.core, "get_pool_price", poolKeyFelts(key));
  const sqrt = Number(fromU256(pp[0], pp[1])) / 2 ** 128;
  const raw10 = sqrt * sqrt; // token1/token0
  const quotePerTokenRaw = tokenIs0 ? raw10 : 1 / raw10;
  const priceQuote = quotePerTokenRaw * 10 ** (18 - quote.decimals);
  const priceUsd = priceQuote * qUsd;
  const supply = Number(BigInt(l.supply)) / 1e18;

  // Reserves of the locked position: get_token_info(id, pool_key, bounds).
  let reserves = { token: 0, quote: 0 };
  if (l.nftId) {
    try {
      const lowerTick = tokenIs0 ? l.initialTick : -Math.floor(88722883 / l.pool.tickSpacing) * l.pool.tickSpacing;
      const upperTick = tokenIs0 ? Math.floor(88722883 / l.pool.tickSpacing) * l.pool.tickSpacing : l.initialTick;
      const ti = (t: number) => [hexFelt(Math.abs(t)), t < 0 ? "0x1" : "0x0"];
      const info = await snCall(EKUBO.positions, "get_token_info", [hexFelt(BigInt(l.nftId)), ...poolKeyFelts(key), ...ti(lowerTick), ...ti(upperTick)]);
      // GetTokenInfoResult: pool_price { sqrt_ratio u256, tick i129 }, liquidity, amount0, amount1, fees0, fees1
      const a0 = Number(BigInt(info[5])), a1 = Number(BigInt(info[6]));
      const [tokRaw, qRaw] = tokenIs0 ? [a0, a1] : [a1, a0];
      reserves = { token: tokRaw / 1e18, quote: qRaw / 10 ** quote.decimals };
    } catch {
      /* reserves unread */
    }
  } else if (l.feeLocker && l.locker && l.positionId) {
    // A fee-locker launch: its position lives in Ekubo Core (no NFT); its amounts from its
    // liquidity at the pool's price.
    try {
      const st = await snCall(l.locker, "position_state", [hexFelt(BigInt(l.positionId))]);
      const maxT = Math.floor(88722883 / l.pool.tickSpacing) * l.pool.tickSpacing;
      const [lo, hi] = tokenIs0 ? [l.initialTick, maxT] : [-maxT, l.initialTick];
      const a = positionAmounts(BigInt(st[0]), fromU256(pp[0], pp[1]), lo, hi);
      const [tokRaw, qRaw] = tokenIs0 ? [a.amount0, a.amount1] : [a.amount1, a.amount0];
      reserves = { token: tokRaw / 1e18, quote: qRaw / 10 ** quote.decimals };
    } catch {
      /* reserves unread */
    }
  }

  // Trades: our token's Transfers name the transactions (the NEWEST ones, read back from the head:
  // reading forward from the launch block stopped at 20 pages, so a launch past 20k transfers
  // would have shown its first trades forever); their receipts carry the Swapped events. Reads a
  // busy node answers with -32005 inside HTTP 200 are retried on the next node, and a read that
  // still comes back short fails (the last good tape stays up) rather than dropping trades.
  const head = maxTrades ? Number(await snRpc<number>("starknet_blockNumber", [])) : 0;
  const recent = maxTrades ? await coreTxs(l.token, head, maxTrades, l.block) : [];
  const swaps = recent.length;
  const [receipts, bodies] = await Promise.all([
    marketBatch<{ block_number: number; events: { from_address: string; keys: string[]; data: string[] }[] }>(recent.map((h) => ({ method: "starknet_getTransactionReceipt", params: { transaction_hash: h } }))),
    batch<{ sender_address?: string }>(recent.map((h) => ({ method: "starknet_getTransactionByHash", params: { transaction_hash: h } }))),
  ]);
  const blocks = [...new Set(receipts.map((r) => r?.block_number).filter((b): b is number => typeof b === "number"))];
  const headers = await marketBatch<{ timestamp: number }>(blocks.map((b) => ({ method: "starknet_getBlockWithTxHashes", params: { block_id: { block_number: b } } })));
  const ts = new Map(blocks.map((b, i) => [b, headers[i]?.timestamp ?? 0]));

  const trades: LaunchTrade[] = [];
  recent.forEach((h, i) => {
    const rc = receipts[i];
    if (!rc) return;
    // ONE row per tx + side: a routed swap (Ekubo/AVNU split, StarkPad router) emits a Swapped event per leg, and one
    // row per event was the tape's double count (2026-12-12, STARKPerps tx 0x5d7a7c36…: 10 legs stored beside the
    // market read's summed row, lib/tapeLegs.ts dropLegCopies). Raw amounts summed, the price the effective one.
    const sum = new Map<"buy" | "sell", { tok: bigint; q: bigint }>();
    for (const e of rc.events) {
      if (!sameAddress(e.from_address, EKUBO.core) || BigInt(e.keys[0]) !== SWAPPED || e.data.length !== 21) continue;
      const d = e.data;
      if (!sameAddress(d[1], key.token0) || !sameAddress(d[2], key.token1) || BigInt(d[3]) !== key.fee || Number(BigInt(d[4])) !== key.tickSpacing) continue;
      // Deltas are the pool's side: positive = paid in, negative = paid out.
      const d0 = i129v(d[12], d[13]);
      const d1 = i129v(d[14], d[15]);
      const [dTok, dQ] = tokenIs0 ? [d0, d1] : [d1, d0];
      const side = dTok < 0n ? "buy" : "sell";
      if (dTok === 0n) continue;
      const acc = sum.get(side) ?? { tok: 0n, q: 0n };
      acc.tok += dTok < 0n ? -dTok : dTok;
      acc.q += dQ < 0n ? -dQ : dQ;
      sum.set(side, acc);
    }
    for (const [side, acc] of sum) {
      const tokenAmount = Number(acc.tok) / 1e18;
      const quoteAmount = Number(acc.q) / 10 ** quote.decimals;
      if (!(tokenAmount > 0)) continue;
      const real = realTrader(rc.events, l.token, side, bodies[i]?.sender_address ?? null);
      trades.push({
        time: ts.get(rc.block_number) ?? 0,
        side,
        priceUsd: (quoteAmount / tokenAmount) * qUsd,
        tokenAmount,
        quoteAmount,
        valueUsd: quoteAmount * qUsd,
        // the END wallet (the buy's recipient, the sell's source), never the tx sender when it is a relayer: pump.fun's
        // relayer sent two STARKPerps buys whose tokens went to the buyer's own account (lib/starknet/realTrader.ts)
        trader: real.trader ?? "0x" + "0".padStart(64, "0"),
        txHash: h,
        ...(real.via ? { via: real.via } : {}),
      });
    }
  });
  trades.sort((a, b) => a.time - b.time);
  const v: LaunchMarket = {
    priceUsd,
    priceQuote,
    quoteUsd: qUsd,
    mcapUsd: priceUsd * supply,
    liquidityUsd: honestLiquidity(reserves.token * priceUsd, reserves.quote * qUsd),
    reserves,
    trades,
    swaps,
  };
  cache.set(k, { at: Date.now(), v });
  return v;
}

export interface LaunchStatus { priceUsd: number; mcapUsd: number; liquidityUsd: number; soldPct: number }
const statusCache = new LruMap<string, { at: number; v: LaunchStatus }>(1000); // bounded, LRU (2026-12-07 perf audit)

/** The board's view of a launch: two reads (pool price + the locked position), cached 20 s. */
/** The last status read for a launch (any age), without reading: the board's launches past its full-read set. */
export const launchStatusPeek = (token: string): LaunchStatus | null => statusCache.get(token)?.v ?? null;
export async function launchStatus(l: StarknetLaunch): Promise<LaunchStatus | null> {
  const hit = statusCache.get(l.token);
  if (hit && Date.now() - hit.at < 20_000) return hit.v;
  try {
    const quote = launchPairOf(l.quote)!;
    const key = { ...l.pool, fee: BigInt(l.pool.fee) };
    const tokenIs0 = sameAddress(key.token0, l.token);
    const ti = (t: number) => [hexFelt(Math.abs(t)), t < 0 ? "0x1" : "0x0"];
    const maxT = Math.floor(88722883 / l.pool.tickSpacing) * l.pool.tickSpacing;
    const [lowerTick, upperTick] = tokenIs0 ? [l.initialTick, maxT] : [-maxT, l.initialTick];
    const [pp, info, qUsd] = await Promise.all([
      snCall(EKUBO.core, "get_pool_price", poolKeyFelts(key)),
      l.nftId ? snCall(EKUBO.positions, "get_token_info", [hexFelt(BigInt(l.nftId)), ...poolKeyFelts(key), ...ti(lowerTick), ...ti(upperTick)]) : l.feeLocker && l.locker && l.positionId ? snCall(l.locker, "position_state", [hexFelt(BigInt(l.positionId))]) : Promise.resolve(null),
      quote.symbol === "USDC" ? Promise.resolve(1) : quoteUsd(quote.address, quote.decimals),
    ]);
    const sqrt = Number(fromU256(pp[0], pp[1])) / 2 ** 128;
    const raw = tokenIs0 ? sqrt * sqrt : 1 / (sqrt * sqrt);
    const priceUsd = raw * 10 ** (18 - quote.decimals) * qUsd;
    const supply = Number(BigInt(l.supply)) / 1e18;
    let liquidityUsd = 0, soldPct = 0;
    if (info) {
      // (fee locker: position_state = liquidity, fees0, fees1 -> amounts at the pool's price)
      const fa = l.nftId ? null : positionAmounts(BigInt(info[0]), fromU256(pp[0], pp[1]), lowerTick, upperTick);
      const [a0, a1] = fa ? [fa.amount0, fa.amount1] : [Number(BigInt(info[5])), Number(BigInt(info[6]))];
      const [tokRaw, qRaw] = tokenIs0 ? [a0, a1] : [a1, a0];
      const pooled = (supply * l.pooledPct) / 100;
      liquidityUsd = honestLiquidity((tokRaw / 1e18) * priceUsd, (qRaw / 10 ** quote.decimals) * qUsd);
      soldPct = pooled > 0 ? Math.max(0, Math.min(100, (1 - tokRaw / 1e18 / pooled) * 100)) : 0;
    }
    const v = { priceUsd, mcapUsd: priceUsd * supply, liquidityUsd, soldPct };
    statusCache.set(l.token, { at: Date.now(), v });
    return v;
  } catch {
    return hit?.v ?? null;
  }
}
