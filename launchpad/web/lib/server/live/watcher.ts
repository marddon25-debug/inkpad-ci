import "server-only";
// The EVENT-DRIVEN conditional-order watcher (stop / limit / TP-SL / trailing / % move / mcap).
// Non-custodial like before: it only moves an order armed -> triggered (inside a compare-and-set)
// and alerts; the user signs every trade.
//
//   MIRROR   an in-memory OrderBook of armed orders by (chain, token), synced from the sharded index
//            (lib/server/live/condIndex.ts): one small revs blob per second, then only the shards and
//            wallets whose rev moved. Orders placed on THIS machine land in the mirror at once.
//   PUSH     Arc launcher tokens are priced by the PoolManager Swap feed (lib/server/live/arcFeed.ts):
//            a swap evaluates that token's orders the moment it arrives. O(events), not O(orders x polls).
//   POLL     tokens the feed cannot price (pad tokens, KyberSwap-routed tokens, other chains), and every
//            token while the feed is unhealthy, are re-priced each tick as before (one read per token).
//   ONCE     both Fly machines watch (either can die without a gap); the armed -> triggered move is a
//            KV compare-and-set, so exactly one machine wins, sends the push and records the fire. The
//            loser's CAS reads the triggered order and only refreshes its mirror and its local streams.
//
// State is on globalThis (Next bundles the tick route and the stream route separately).
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { freshQuote, primeFreshQuote } from "@/lib/server/account/livePrice";
import { sendPush } from "@/lib/server/push/push";
import { orderKindLabel } from "@/lib/live/orders";
import { tickWallet, PRICE_MAX_AGE_MS, type PriceMcap } from "@/lib/live/conditionWatch";
import { sliceNeedsAlert, sliceUpkeep } from "@/lib/live/twap";
import { OrderBook, INDEX_SHARDS, changedShards, decide, diffShard, mustWrite } from "@/lib/live/orderBook";
import type { ConditionOrder } from "@/lib/live/conditionTypes";
import { indexRevs, indexShard, indexTouch, indexRemoveIf } from "./condIndex";
import { arcFeedHealthy, arcFeedSubscribe, arcFeedWatch, arcFeedStats, type FeedPrice } from "./arcFeed";
import { busOrder, busPrice, busTokens } from "./bus";
import { inkOrderPath } from "@/lib/inkpad/site";

export const walletKey = (chain: string, maker: string) => `live:cond:${chain}:${maker.toLowerCase()}`;
/** The pre-2026-10-29 index (one array, capped at 2,000): read and migrated into the shards. */
export const LEGACY_INDEX_KEY = "live:cond-index";
export const INDEX_PREFIX = "live:cond2";
const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";
/** The page a push opens to sign a triggered order: an Ink order on INK Launcher's token page, the rest as before. */
const executeUrl = (o: ConditionOrder): string => {
  const ink = inkOrderPath(o.chain, o.token);
  return ink ? `${BASE}${ink}?execute=${encodeURIComponent(o.id)}` : `${BASE}/${o.page === "terminal" ? "terminal" : "token"}/${o.token}?chain=${o.chain}&execute=${encodeURIComponent(o.id)}`;
};
// KV budget (2026-12-05, Upstash rate-limited prod): these three reads ran even with no order anywhere, ~98 commands a
// minute per watcher. Orders placed on THIS machine (the leader) reach the mirror in-process (watcherUpsert) and an order
// placed already past its trigger fires in its own write on either machine, so the revs poll only has to notice an
// order placed on the OTHER machine that has not crossed yet: within 2 s instead of 1 s. The full scan is the safety net
// for a lost revs bump (5 min), and the pre-2026-10-29 index has long been migrated (10 min). ~37 commands a minute.
const SYNC_MS = 2_000;
const LEGACY_MS = 600_000;
const FULL_SCAN_MS = 300_000;
const SAFETY_POLL_MS = 5_000; // feed-priced tokens are still re-read this often (belt and braces)
const isActive = (o: ConditionOrder) => o.status === "armed" || o.status === "triggered";

interface Watch {
  book: OrderBook;
  revsSeen: number[] | null;
  syncAt: number;
  fullAt: number;
  syncing: Promise<void> | null;
  ticking: boolean;
  legacyAt: number;
  feedable: Map<string, boolean | Promise<boolean>>; // chain|token -> priced by the push feed
  polledAt: Map<string, number>;
  /** Tokens an order was just placed on: the next poll accepts the price the placement itself used (≤2 s, shared cache)
   *  instead of re-reading the chain, so an order placed past its trigger fires on that first pass (v409 live: the
   *  re-read added 0.7-0.9 s). */
  justPlaced: Set<string>;
  writing: Map<string, { pm: PriceMcap; token: string } | null>; // entry -> a newer price queued while a CAS runs
  unsub: (() => void) | null;
  fires: number[]; // ms from the price reaching us to the CAS that fired it (newest 500)
  stats: { triggered: number; expired: number; pushEvents: number; polls: number; casWrites: number };
}
const G = globalThis as { __unipadWatch?: Watch };
const W = (): Watch => (G.__unipadWatch ??= {
  book: new OrderBook(), revsSeen: null, syncAt: 0, fullAt: Date.now(), syncing: null, ticking: false, legacyAt: 0, feedable: new Map(), polledAt: new Map(), justPlaced: new Set(), writing: new Map(), unsub: null, fires: [],
  stats: { triggered: 0, expired: 0, pushEvents: 0, polls: 0, casWrites: 0 },
});

/** Called by place / cancel / consume on this machine: the mirror sees the change before any sync. */
export function watcherUpsert(chain: string, maker: string, orders: ConditionOrder[], rev: number): void {
  const w = W();
  w.book.set(`${chain}|${maker.toLowerCase()}`, structuredClone(orders), rev);
  // Price the new order's token on the very next tick (the place kicks one). A pushed (Arc launcher) token is otherwise
  // only re-read every SAFETY_POLL_MS between swaps, so an order placed already past its trigger on a quiet pool
  // waited up to 5 s (measured live 2026-11-08: 0.6-4.9 s on Arc vs 0.3-1 s on polled chains).
  for (const o of orders) if (o.status === "armed") { const k = `${chain}|${o.token.toLowerCase()}`; w.polledAt.delete(k); w.justPlaced.add(k); }
}

/** Mark a user change in the index (place / cancel / consume). Returns the rev for watcherUpsert. */
export const watcherTouch = (chain: string, maker: string): Promise<number> => indexTouch(INDEX_PREFIX, `${chain}|${maker.toLowerCase()}`);

async function loadWallet(w: Watch, entry: string, rev: number) {
  const [chain, maker] = entry.split("|");
  if (!chain || !maker) return;
  const orders = await kvMutate<ConditionOrder[], ConditionOrder[]>(walletKey(chain, maker), () => [], (cur) => ({ result: cur }));
  if (!orders.some(isActive)) {
    // Nothing left to watch: drop it from the index, unless a place / cancel moved its rev meanwhile.
    w.book.drop(entry);
    await indexRemoveIf(INDEX_PREFIX, entry, rev).catch(() => false);
    return;
  }
  w.book.set(entry, orders, rev);
}

async function sync(w: Watch, now: number) {
  if (now - w.syncAt >= SYNC_MS) {
    w.syncAt = now;
    const revs = await indexRevs(INDEX_PREFIX);
    // Every shard once a minute regardless of revs (a revs bump that was lost still lands within a minute).
    const full = now - w.fullAt >= FULL_SCAN_MS;
    if (full) w.fullAt = now;
    const shards = full ? Array.from({ length: INDEX_SHARDS }, (_, i) => i) : changedShards(w.revsSeen, revs);
    if (shards.length) {
      const mirror = w.book.revs();
      for (const n of shards) {
        const shard = await indexShard(INDEX_PREFIX, n);
        const { load, drop } = diffShard(mirror, shard, n, INDEX_SHARDS);
        // rev 0 = placed on this machine and not indexed yet (its index write is still retrying): keep watching it.
        for (const e of drop) if ((w.book.wallets.get(e)?.rev ?? 0) > 0) w.book.drop(e);
        // Bounded parallelism: a cold boot at 10k wallets reads them 16 at a time.
        for (let i = 0; i < load.length; i += 16) await Promise.all(load.slice(i, i + 16).map((e) => loadWallet(w, e, shard[e]).catch(() => {})));
      }
    }
    w.revsSeen = revs;
  }
  if (now - w.legacyAt >= LEGACY_MS) {
    w.legacyAt = now;
    const legacy = await kvLoad<string[]>(LEGACY_INDEX_KEY, []).catch(() => [] as string[]);
    // Migrate: a shard entry first (so the wallet is never unindexed), then out of the old list in one write.
    const moved: string[] = [];
    for (let i = 0; i < legacy.length; i += 16) {
      await Promise.all(legacy.slice(i, i + 16).map(async (e) => {
        const rev = await indexTouch(INDEX_PREFIX, e).catch(() => 0);
        if (!rev) return;
        await loadWallet(w, e, rev).catch(() => {});
        moved.push(e);
      }));
    }
    if (moved.length) {
      const gone = new Set(moved);
      await kvMutate<string[], void>(LEGACY_INDEX_KEY, () => [], (cur) => (cur.some((x) => gone.has(x)) ? { next: cur.filter((x) => !gone.has(x)), result: undefined } : { result: undefined })).catch(() => {});
    }
  }
}

/** Orders a placement fired in its own write (placed already past the trigger): count, alert and stream them exactly
 *  like a watcher fire. The CAS that stored them as triggered is what makes this once-only. */
export function announceFired(fired: ConditionOrder[], seenAt: number): void {
  const w = W();
  for (const o of fired) {
    w.stats.triggered++;
    w.fires.push(Date.now() - seenAt);
    if (w.fires.length > 500) w.fires.shift();
    alert(o);
    busOrder(o);
  }
}

async function alertSlices(w: Watch, entry: string, now: number) {
  if (w.writing.has(entry)) return; // a price write holds this wallet: the next tick alerts
  const [chain, maker] = entry.split("|");
  const res = await kvMutate<ConditionOrder[], { due: ConditionOrder[]; cur: ConditionOrder[] }>(walletKey(chain, maker), () => [], (cur) => {
    const r = sliceUpkeep(cur, now);
    return r.changed ? { next: cur, result: { due: r.due, cur } } : { result: { due: [], cur } };
  });
  w.book.set(entry, structuredClone(res.cur));
  for (const o of res.due) {
    const d = o.dca!;
    const what = o.side === "buy" ? `Buy with ${o.amount}` : `Sell ${o.amount} $${o.symbol}`;
    void sendPush(o.maker, {
      title: `${d.fills ? "TWAP" : "DCA"} slice ${d.done + 1}/${d.rounds} due · $${o.symbol}`,
      body: `${what} now. Tap to sign.`,
      url: executeUrl(o),
      tag: `${o.id}#${d.done}`,
    });
    busOrder(o);
  }
}

function alert(o: ConditionOrder) {
  void sendPush(o.maker, {
    title: `${orderKindLabel(o)} hit · $${o.symbol}`,
    body: `${o.reason || "Trigger crossed."} Tap to sign.`,
    url: executeUrl(o),
    tag: o.id,
  });
}

/** Write one wallet through CAS at this price (single-flight per wallet; a newer price waits its turn). */
async function write(w: Watch, entry: string, token: string | null, pm: PriceMcap | undefined, seenAt: number): Promise<void> {
  if (w.writing.has(entry)) { if (token && pm) w.writing.set(entry, { token, pm }); return; }
  w.writing.set(entry, null);
  try {
    const [chain, maker] = entry.split("|");
    const mirror = w.book.wallets.get(entry);
    const peaks = new Map((mirror?.orders ?? []).filter((o) => o.peak).map((o) => [o.id, o.peak!]));
    const wasArmed = new Set((mirror?.orders ?? []).filter((o) => o.status === "armed").map((o) => o.id));
    const wasFired = new Set((mirror?.orders ?? []).filter((o) => o.status === "triggered").map((o) => o.id));
    const now = Date.now();
    const res = await kvMutate<ConditionOrder[], { fired: ConditionOrder[]; cur: ConditionOrder[]; wrote: boolean }>(walletKey(chain, maker), () => [], (cur) => {
      // The mirror may hold a higher trailing peak than the store (peaks are written at most every 5 s).
      for (const o of cur) if (o.status === "armed" && (peaks.get(o.id) || 0) > (o.peak || 0)) o.peak = peaks.get(o.id);
      const r = tickWallet(cur, (t) => (token === null || t === token ? pm : undefined), now);
      return r.changed ? { next: cur, result: { fired: r.fired, cur, wrote: true } } : { result: { fired: r.fired, cur, wrote: false } };
    });
    w.stats.casWrites += res.wrote ? 1 : 0;
    w.book.set(entry, structuredClone(res.cur));
    const st = w.book.wallets.get(entry);
    if (st && res.wrote) st.peakWrittenAt = now;
    for (const o of res.fired) {
      w.stats.triggered++;
      w.fires.push(Date.now() - seenAt);
      if (w.fires.length > 500) w.fires.shift();
      alert(o);
    }
    // Every status this machine's streams have not seen yet: what this write fired (ALWAYS, even an order placed a moment
    // ago and not in the mirror yet: before, it fired in KV but its event was never sent, so the page only learned on its
    // 15 s backstop poll, measured live 2026-11-08), and what the other machine fired or what expired (a fired order
    // nobody executed included: it ends at its deadline too, and its page must stop offering "Execute now").
    const told = new Set<string>();
    for (const o of res.fired) { told.add(o.id); busOrder(o); }
    for (const o of res.cur) {
      if (told.has(o.id) || !((wasArmed.has(o.id) && o.status !== "armed") || (wasFired.has(o.id) && o.status === "expired"))) continue;
      if (o.status === "expired") w.stats.expired++;
      busOrder(o);
    }
  } finally {
    const next = w.writing.get(entry);
    w.writing.delete(entry);
    if (next) void evaluate(w, entry, next.token, next.pm, Date.now());
  }
}

async function evaluate(w: Watch, entry: string, token: string, pm: PriceMcap, seenAt: number) {
  const st = w.book.wallets.get(entry);
  if (!st) return;
  const now = Date.now();
  const d = decide(st.orders, token, pm, now);
  if (mustWrite(d, st, now)) return write(w, entry, token, pm, seenAt);
  // Not worth a write yet: keep the mirror's trailing peaks current so the next fire uses the true peak.
  if (d.peak) for (const o of st.orders) if (o.status === "armed" && o.kind === "trailing" && o.token.toLowerCase() === token && pm.price > (o.peak || 0)) o.peak = pm.price;
}

/** One price for one token: fan it out to the streams, then evaluate only that token's orders. */
export async function onPrice(chain: string, token: string, pm: PriceMcap, seenAt: number, block?: number, pool?: { sqrtPriceX96?: string; liquidity?: string }): Promise<void> {
  const w = W();
  const t = token.toLowerCase();
  if (pm.price > 0) {
    busPrice({ chain, token: t, priceUsd: pm.price, mcapUsd: pm.mcap, block, seenAt, sqrtPriceX96: pool?.sqrtPriceX96, liquidity: pool?.liquidity });
    primeFreshQuote(chain, t, pm.price, pm.mcap); // a placement right after this swap reads this price, not the chain
  }
  await Promise.all(w.book.walletsFor(chain, t).map((e) => evaluate(w, e, t, pm, seenAt).catch(() => {})));
}

function ensureFeed(w: Watch) {
  if (w.unsub) return;
  w.unsub = arcFeedSubscribe((p: FeedPrice) => {
    w.stats.pushEvents++;
    void onPrice(p.chain, p.token, { price: p.priceUsd, mcap: p.mcapUsd }, p.seenAt, p.block, p);
  });
}

function feedable(w: Watch, key: string): boolean {
  const [chain, token] = key.split("|");
  if (chain !== "arc-mainnet") return false;
  const v = w.feedable.get(key);
  if (typeof v === "boolean") return v;
  if (!v) {
    const p = arcFeedWatch(token).then((ok) => { w.feedable.set(key, ok); return ok; }, () => { w.feedable.delete(key); return false; });
    w.feedable.set(key, p);
  }
  return false; // polled until the feed confirms it
}

/** One watcher pass (the boot's pinger calls it every 250 ms while armed, 1 s idle). */
export async function watcherTick(): Promise<{ wallets: number; evaluated: number; triggered: number; expired: number }> {
  const w = W();
  ensureFeed(w);
  const before = { t: w.stats.triggered, e: w.stats.expired };
  const now = Date.now();
  // In the background, one at a time: a cold boot at 10k wallets (or the one-time legacy migration) takes
  // seconds, and the price polls / expiries below must not wait for it.
  if (!w.syncing) w.syncing = sync(w, now).catch(() => { /* the store is down: keep watching the mirror */ }).finally(() => { w.syncing = null; });
  if (w.ticking) return { wallets: w.book.activeWallets, evaluated: w.book.armed, triggered: 0, expired: 0 };
  w.ticking = true;
  try { return await pass(w, now, before); } finally { w.ticking = false; }
}

async function pass(w: Watch, now: number, before: { t: number; e: number }): Promise<{ wallets: number; evaluated: number; triggered: number; expired: number }> {
  // Tokens to poll: everything the push feed doesn't price (or all of them while it is unhealthy),
  // plus a slow safety read of the pushed ones. Streams' tokens are included so a page watching a
  // token with no orders still gets prices. One read per token, never per order.
  const healthy = arcFeedHealthy();
  const keys = new Set([...w.book.tokens(), ...busTokens()]);
  const due: string[] = [];
  for (const k of keys) {
    const pushed = feedable(w, k) && healthy;
    const every = pushed ? SAFETY_POLL_MS : 0;
    if (now - (w.polledAt.get(k) || 0) >= every) due.push(k);
  }
  await Promise.all(due.map(async (k) => {
    const [chain, token] = k.split("|");
    w.polledAt.set(k, now);
    const placed = w.justPlaced.delete(k);
    const q = await freshQuote(chain, token, placed ? 2_000 : PRICE_MAX_AGE_MS).catch(() => null);
    w.stats.polls++;
    if (q && q.priceUsd > 0) await onPrice(chain, token, { price: q.priceUsd, mcap: q.mcapUsd }, Date.now());
  }));
  for (const k of w.polledAt.keys()) if (!keys.has(k)) w.polledAt.delete(k);
  // Expiry is time-based: a cheap in-memory scan, a write only for the wallets that have one due. Armed AND fired-but-not-
  // executed orders: price events only reach wallets with an armed order on the priced token, so a wallet whose only open
  // order had fired was never swept and stayed "triggered" (offered for execution, kept on the fast cadence) forever. The
  // write is the wallet's compare-and-set through tickWallet with no price: it only expires, never fires, and leaves a
  // cancelled or executed order (as the store has it, whatever the mirror says) alone.
  for (const [entry, st] of w.book.wallets) if (st.orders.some((o) => isActive(o) && now >= o.expiresAt)) void write(w, entry, null, undefined, now).catch(() => {});
  // A DCA round / TWAP slice that came due: one push per round (the CAS on alertedRound makes it exactly once).
  for (const [entry, st] of w.book.wallets) if (st.orders.some((o) => sliceNeedsAlert(o, now))) void alertSlices(w, entry, now).catch(() => {});
  return { wallets: w.book.activeWallets, evaluated: w.book.armed, triggered: w.stats.triggered - before.t, expired: w.stats.expired - before.e };
}

const pct = (a: number[], q: number) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
export function watcherStats() {
  const w = W();
  return { wallets: w.book.wallets.size, armed: w.book.armed, tokens: w.book.tokens().length, ...w.stats, fireMs: { n: w.fires.length, p50: pct(w.fires, 0.5), p95: pct(w.fires, 0.95) }, feed: arcFeedStats() };
}
