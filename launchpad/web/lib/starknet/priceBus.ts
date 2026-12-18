// Starknet live prices (owner 2026-12-07: "prices needs to be updated in real time"). ONE in-process fan-out: the trade
// indexer publishes a token's price after each LANDED read (lib/server/tradeIndexer.ts snapshot: accepted blocks only,
// never a pending trade), changed values only; every open /api/starknet/prices/stream connection subscribes. Updates
// are coalesced into one batch per COALESCE_MS, so a burst of trades is one message per client, and no client causes
// an upstream read of its own. Pure (no server imports): scripts/sn-price-bus.test.mjs.

export interface PriceTick {
  /** token (felt hex, lowercase, no leading zeros) */
  t: string;
  /** USD price */
  p: number;
  /** USD market cap, 0 = unknown */
  m: number;
  /** 24 h change in percent, null = unknown */
  c: number | null;
  /** newest landed trade, unix seconds (0 = none known) */
  at: number;
}
type Sub = (ticks: PriceTick[]) => void;
interface Bus { last: Map<string, PriceTick>; pending: Map<string, PriceTick>; subs: Set<Sub>; timer: ReturnType<typeof setTimeout> | null; batches: number; published: number }

export const COALESCE_MS = 400;
const MAX_TOKENS = 5_000;
const g = globalThis as { __snPriceBus?: Bus };
const bus = (): Bus => (g.__snPriceBus ??= { last: new Map(), pending: new Map(), subs: new Set(), timer: null, batches: 0, published: 0 });

/** The bus's token key: lowercase felt hex without leading zeros (0x039db4… and 0x39db4… are one token). */
export function priceKey(token: string): string {
  try { return `0x${BigInt(token).toString(16)}`; } catch { return ""; }
}

function flush(): void {
  const b = bus();
  b.timer = null;
  if (!b.pending.size) return;
  const batch = [...b.pending.values()];
  b.pending.clear();
  b.batches++;
  for (const s of b.subs) { try { s(batch); } catch { /* a closed client drops itself */ } }
}

/** A landed read's price. Returns true when it changed (and was queued for the next batch). */
export function publishPrice(x: { token: string; priceUsd: number; mcapUsd?: number; change24h?: number | null; lastTradeAt?: number }): boolean {
  const t = priceKey(x.token);
  if (!t || !(x.priceUsd > 0) || !Number.isFinite(x.priceUsd)) return false;
  const tick: PriceTick = {
    t, p: x.priceUsd,
    m: x.mcapUsd && x.mcapUsd > 0 && Number.isFinite(x.mcapUsd) ? x.mcapUsd : 0,
    c: x.change24h !== undefined && x.change24h !== null && Number.isFinite(x.change24h) ? x.change24h : null,
    at: x.lastTradeAt && x.lastTradeAt > 0 ? Math.floor(x.lastTradeAt) : 0,
  };
  const b = bus();
  const prev = b.last.get(t);
  if (prev && prev.p === tick.p && prev.m === tick.m && prev.c === tick.c && prev.at === tick.at) return false;
  if (!prev && b.last.size >= MAX_TOKENS) b.last.delete(b.last.keys().next().value as string);
  b.last.delete(t);
  b.last.set(t, tick);
  b.pending.set(t, tick);
  b.published++;
  if (!b.timer) {
    b.timer = setTimeout(flush, COALESCE_MS);
    (b.timer as unknown as { unref?: () => void }).unref?.();
  }
  return true;
}

/** Called with every batch of changed prices until the returned function is called. */
export function subscribePrices(fn: Sub): () => void {
  const b = bus();
  b.subs.add(fn);
  return () => { b.subs.delete(fn); };
}

/** The last known price of each token (all, or the given ones). */
export function priceSnapshot(tokens?: ReadonlySet<string> | null): PriceTick[] {
  const b = bus();
  if (!tokens) return [...b.last.values()];
  const out: PriceTick[] = [];
  for (const t of tokens) { const x = b.last.get(t); if (x) out.push(x); }
  return out;
}

export const priceBusStats = () => { const b = bus(); return { tokens: b.last.size, clients: b.subs.size, batches: b.batches, published: b.published }; };

// ── big buys (owner 2026-12-07: "for buys over 500 usd, it needs to be shown as notifications, but once at a time.. and
// only about starkpad tokens"): the indexer publishes each landed STARKPad buy of BIG_BUY_USD or more (lib/starknet/
// bigBuys.ts picks them: legs merged per tx first) on the same bus; the stream sends them as `bigbuy` events. Once per
// transaction per process; the last minute's are kept for a stream that opens (the page drops the ones it showed).
export interface BigBuyEvent { token: string; symbol: string; logo: string; valueUsd: number; trader: string; txHash: string; time: number }
type BigSub = (b: BigBuyEvent) => void;
interface BigBus { seen: Set<string>; recent: BigBuyEvent[]; subs: Set<BigSub>; published: number }
const RECENT_S = 60;
const g2 = globalThis as { __snBigBus?: BigBus };
const big = (): BigBus => (g2.__snBigBus ??= { seen: new Set(), recent: [], subs: new Set(), published: 0 });

/** Publishes a big buy once per transaction. Returns true when it went out. */
export function publishBigBuy(x: BigBuyEvent, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const t = priceKey(x.token);
  const h = priceKey(x.txHash);
  if (!t || !h || !(x.valueUsd > 0)) return false;
  const b = big();
  if (b.seen.has(h)) return false;
  b.seen.add(h);
  if (b.seen.size > 5_000) b.seen.delete(b.seen.values().next().value as string);
  const ev: BigBuyEvent = { ...x, token: t, txHash: h };
  b.recent = [...b.recent.filter((r) => nowSec - r.time <= RECENT_S), ev].slice(-10);
  b.published++;
  for (const s of b.subs) { try { s(ev); } catch { /* a closed client drops itself */ } }
  return true;
}

/** Called with every new big buy until the returned function is called. */
export function subscribeBigBuys(fn: BigSub): () => void {
  const b = big();
  b.subs.add(fn);
  return () => { b.subs.delete(fn); };
}

/** The last minute's big buys, oldest first (a stream that opens, the fallback poll). */
export function recentBigBuys(nowSec = Math.floor(Date.now() / 1000)): BigBuyEvent[] {
  return big().recent.filter((r) => nowSec - r.time <= RECENT_S);
}

// ── every landed trade (lib/starknet/tradeFlash.ts): `trade` events that flash the token's card green / red ──
export interface TradeEvent { t: string; s: "buy" | "sell"; v: number; h: string; at: number }
type TradeSub = (batch: TradeEvent[]) => void;
interface TradeBus { seen: Set<string>; pending: TradeEvent[]; subs: Set<TradeSub>; timer: ReturnType<typeof setTimeout> | null; published: number }
export const TRADE_COALESCE_MS = 150;
const g3 = globalThis as { __snTradeBus?: TradeBus };
const tbus = (): TradeBus => (g3.__snTradeBus ??= { seen: new Set(), pending: [], subs: new Set(), timer: null, published: 0 });

/** A landed trade (merged per tx), once per tx + token + side per process; batched per TRADE_COALESCE_MS. */
export function publishTrade(x: { token: string; side: "buy" | "sell"; valueUsd: number; txHash: string; time: number }): boolean {
  const t = priceKey(x.token), h = priceKey(x.txHash);
  if (!t || !h || (x.side !== "buy" && x.side !== "sell")) return false;
  const b = tbus();
  const k = `${h}|${t}|${x.side}`;
  if (b.seen.has(k)) return false;
  b.seen.add(k);
  if (b.seen.size > 20_000) b.seen.delete(b.seen.values().next().value as string);
  b.pending.push({ t, s: x.side, v: x.valueUsd > 0 && Number.isFinite(x.valueUsd) ? Math.round(x.valueUsd * 100) / 100 : 0, h, at: Math.floor(x.time) });
  if (b.pending.length > 500) b.pending.splice(0, b.pending.length - 500);
  b.published++;
  if (!b.timer) {
    b.timer = setTimeout(() => {
      b.timer = null;
      const batch = b.pending.splice(0);
      if (batch.length) for (const s of b.subs) { try { s(batch); } catch { /* a closed client drops itself */ } }
    }, TRADE_COALESCE_MS);
    (b.timer as unknown as { unref?: () => void }).unref?.();
  }
  return true;
}

export function subscribeTrades(fn: TradeSub): () => void {
  const b = tbus();
  b.subs.add(fn);
  return () => { b.subs.delete(fn); };
}
