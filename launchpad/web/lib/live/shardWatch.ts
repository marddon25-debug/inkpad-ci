// The Arc order watcher's design (lib/server/live/watcher.ts + condIndex.ts), storage-agnostic so the
// Starknet and Sui watchers share it and the tests can drive it on an in-memory store with two
// "machines". No I/O and no server-only here: the server plugs its KV (kvMutate / kvLoad), price
// reader, push alert and stream bus in (lib/server/starknet/conditions.ts, lib/server/sui/conditions.ts).
//
//   INDEX    `<prefix>:ix:<n>` {entry: rev} shards + a coalesced `<prefix>:revs` blob (no wallet cap).
//            Removal is conditional on the rev the remover saw: a place that lands between a watcher's
//            read and its prune bumps the rev, so the prune is refused and the wallet stays watched.
//   MIRROR   an OrderBook (lib/live/orderBook.ts) synced in the background, single-flight: the revs blob
//            once a second, then only the shards / wallets that moved; every shard once a minute; the old
//            one-array index migrated into the shards automatically.
//   TICK     one price read per token per tick (never per wallet), then only that token's wallets are
//            evaluated; a KV write only when an order fires, expires or sets a new trailing peak
//            (peaks at most every PEAK_WRITE_MS per wallet).
//   ONCE     the armed -> triggered move is a compare-and-set on the wallet blob: of two machines seeing
//            the same crossing exactly one fires (alerts); the other only refreshes its mirror.
import type { ConditionOrder } from "./conditionTypes";
import { tickWallet, type PriceMcap } from "./conditionWatch";
import { OrderBook, INDEX_SHARDS, shardOf, changedShards, diffShard, decide, mustWrite } from "./orderBook";
import { sliceNeedsAlert, sliceUpkeep } from "./twap";

/** The KV surface the watcher needs. `mutate` is an UNCACHED read + compare-and-set (kvMutate);
 *  `load` may be cached (kvLoad, only used for the legacy index). */
export interface CondStore {
  mutate<T, R>(key: string, empty: () => T, apply: (cur: T) => { next?: T; result: R }): Promise<R>;
  load<T>(key: string, fallback: T): Promise<T>;
}

export interface ShardWatchConfig {
  /** Index prefix, e.g. "sn:cond2" -> `sn:cond2:ix:<n>` + `sn:cond2:revs`. */
  prefix: string;
  /** The pre-shard one-array index (migrated, then emptied). */
  legacyIndexKey: string;
  /** Old index item -> entry "chain|maker" (null = junk, dropped from the old list). */
  legacyEntry: (raw: string) => string | null;
  /** Entry "chain|maker" -> the wallet's order blob key. */
  walletKey: (entry: string) => string;
  /** The chain's own price for a token (one call per token per tick). */
  price: (chain: string, token: string) => Promise<PriceMcap | null>;
  /** Exactly once per fire, on the machine whose CAS won. */
  alert?: (o: ConditionOrder) => void;
  /** Every price read (for the live stream). */
  publishPrice?: (chain: string, token: string, pm: PriceMcap, seenAt: number) => void;
  /** A DCA round / TWAP slice came due: called once per round, on the machine whose CAS marked it (a push). */
  sliceDue?: (o: ConditionOrder) => void;
  /** Every order this machine saw leave "armed" (fired here or elsewhere, expired). */
  publishOrder?: (o: ConditionOrder) => void;
  /** "chain|token" keys some open stream wants prices for (already filtered to this chain family). */
  listened?: () => string[];
  now?: () => number;
  syncMs?: number;
  fullScanMs?: number;
  legacyMs?: number;
}

const isActive = (o: ConditionOrder) => o.status === "armed" || o.status === "triggered";
const emptyRevs = () => Array.from({ length: INDEX_SHARDS }, () => 0);

/** Wallet orders as one price applies to them: a market-cap order with no market cap read waits
 *  (tickWallet would otherwise compare price x the launch supply). Applies to the wallet's orders on that token. */
export function effectivePm(orders: readonly ConditionOrder[], token: string, pm: PriceMcap | undefined): PriceMcap | undefined {
  if (!pm || pm.mcap > 0) return pm;
  const t = token.toLowerCase();
  return orders.some((o) => o.status === "armed" && o.basis === "mcap" && o.token.toLowerCase() === t) ? { price: 0, mcap: 0 } : pm;
}

export class ShardWatch {
  readonly book = new OrderBook();
  readonly stats = { triggered: 0, expired: 0, polls: 0, casWrites: 0, loads: 0, prunes: 0, pruneRefused: 0, migrated: 0 };
  private revsSeen: number[] | null = null;
  private syncAt = -Infinity;
  private fullAt: number;
  private legacyAt = -Infinity;
  private syncing: Promise<void> | null = null;
  private ticking = false;
  private writing = new Map<string, { token: string; pm: PriceMcap } | null>();
  private pendingRevs = { shards: new Map<number, number>(), flush: null as Promise<void> | null, backoff: 25 };
  private readonly now: () => number;
  private readonly store: CondStore;
  private readonly cfg: ShardWatchConfig;

  // (no parameter properties: the tests load this file with Node's strip-only TypeScript)
  constructor(store: CondStore, cfg: ShardWatchConfig) {
    this.store = store;
    this.cfg = cfg;
    this.now = cfg.now ?? Date.now;
    this.fullAt = this.now();
  }

  // ── the sharded index ───────────────────────────────────────────────────────────────────────────────
  private shardKey = (n: number) => `${this.cfg.prefix}:ix:${n}`;
  private get revsKey() { return `${this.cfg.prefix}:revs`; }

  /** Coalesced revs bump (one CAS per 25 ms window); never fails the caller (a lost bump is caught by the full scan). */
  private bumpRevs(n: number, rev: number): Promise<void> {
    const q = this.pendingRevs;
    q.shards.set(n, Math.max(rev, q.shards.get(n) || 0));
    if (!q.flush) {
      q.flush = new Promise<void>((resolve) => {
        const run = () => {
          const batch = new Map(q.shards);
          q.shards.clear();
          this.store.mutate<number[], void>(this.revsKey, emptyRevs, (cur) => {
            const next = cur.length === INDEX_SHARDS ? cur : emptyRevs();
            for (const [i, r] of batch) next[i] = Math.max(r, (next[i] || 0) + 1);
            return { next, result: undefined };
          }).then(
            () => { q.backoff = 25; if (q.shards.size) setTimeout(run, 25); else { q.flush = null; resolve(); } },
            () => {
              for (const [i, r] of batch) q.shards.set(i, Math.max(r, q.shards.get(i) || 0));
              q.backoff = Math.min(5_000, q.backoff * 2);
              setTimeout(run, q.backoff);
              resolve();
            },
          );
        };
        setTimeout(run, 25);
      });
    }
    return q.flush;
  }

  /** Record that `entry` changed (adds it when new). Returns the rev written. */
  async touch(entry: string): Promise<number> {
    const n = shardOf(entry);
    const rev = await this.store.mutate<Record<string, number>, number>(this.shardKey(n), () => ({}), (cur) => {
      const r = Math.max(this.now(), (cur[entry] || 0) + 1);
      cur[entry] = r;
      return { next: cur, result: r };
    });
    await this.bumpRevs(n, rev);
    return rev;
  }

  /** Drop `entry` only while it still carries `rev`. */
  async removeIf(entry: string, rev: number): Promise<boolean> {
    const n = shardOf(entry);
    const gone = await this.store.mutate<Record<string, number>, boolean>(this.shardKey(n), () => ({}), (cur) => {
      if (!(entry in cur) || cur[entry] !== rev) return { result: false };
      delete cur[entry];
      return { next: cur, result: true };
    });
    // The bump is a hint for the other machine (its full scan backs it up): a cold boot pruning thousands of
    // dead entries must not wait 25 ms per batch for it.
    if (gone) { this.stats.prunes++; void this.bumpRevs(n, this.now()); } else this.stats.pruneRefused++;
    return gone;
  }

  private async readRevs(): Promise<number[]> {
    const r = await this.store.mutate<number[], number[]>(this.revsKey, emptyRevs, (cur) => ({ result: cur }));
    return r.length === INDEX_SHARDS ? r : emptyRevs();
  }
  private readShard = (n: number) => this.store.mutate<Record<string, number>, Record<string, number>>(this.shardKey(n), () => ({}), (cur) => ({ result: cur }));

  // ── this machine's changes ──────────────────────────────────────────────────────────────────────────
  /** The mirror sees a wallet's new list at once (rev 0 = not indexed yet: never dropped by a sync diff). */
  upsert(entry: string, orders: ConditionOrder[], rev = 0): void {
    this.book.set(entry, structuredClone(orders), rev);
  }

  /** After place / cancel / consume stored `orders`: mirror first, then the index (retried in the
   *  background; the caller waits at most `waitMs`, the order itself is already stored). */
  async changed(entry: string, orders: ConditionOrder[], waitMs = 1_500): Promise<void> {
    this.upsert(entry, orders, 0);
    const attempt = (n: number): Promise<void> => this.touch(entry).then(
      (rev) => this.upsert(entry, orders, rev),
      () => (n < 5 ? new Promise<void>((r) => setTimeout(r, 200 * 2 ** n)).then(() => attempt(n + 1)) : undefined),
    );
    await Promise.race([attempt(0), new Promise((r) => setTimeout(r, waitMs))]);
  }

  // ── sync ────────────────────────────────────────────────────────────────────────────────────────────
  private async loadWallet(entry: string, rev: number): Promise<void> {
    this.stats.loads++;
    const orders = await this.store.mutate<ConditionOrder[], ConditionOrder[]>(this.cfg.walletKey(entry), () => [], (cur) => ({ result: cur }));
    if (orders.some(isActive)) { this.book.set(entry, orders, rev); return; }
    this.book.drop(entry);
    // Nothing left to watch: unindex it, unless a place / cancel moved its rev since we read it.
    const gone = await this.removeIf(entry, rev).catch(() => false);
    if (!gone) {
      // Refused: something landed meanwhile. Watch what is there now (rev 0: the next diff reloads it).
      const now = await this.store.mutate<ConditionOrder[], ConditionOrder[]>(this.cfg.walletKey(entry), () => [], (cur) => ({ result: cur })).catch(() => [] as ConditionOrder[]);
      if (now.some(isActive)) this.book.set(entry, now, 0);
    }
  }

  private async sync(now: number): Promise<void> {
    // KV budget (2026-12-05): Starknet / Sui orders are few, and an order placed on this machine reaches the mirror
    // in-process; the revs poll only notices one placed on the other machine (5 s), the full scan backs up a lost revs
    // bump (5 min), the legacy index is long migrated (10 min). Was 1 s / 60 s / 10 s: ~98 commands a minute, idle.
    const syncMs = this.cfg.syncMs ?? 5_000, fullMs = this.cfg.fullScanMs ?? 300_000, legacyMs = this.cfg.legacyMs ?? 600_000;
    if (now - this.syncAt >= syncMs) {
      this.syncAt = now;
      const revs = await this.readRevs();
      const full = now - this.fullAt >= fullMs;
      if (full) this.fullAt = now;
      const shards = full ? Array.from({ length: INDEX_SHARDS }, (_, i) => i) : changedShards(this.revsSeen, revs);
      if (shards.length) {
        const mirror = this.book.revs();
        for (const n of shards) {
          const shard = await this.readShard(n);
          const { load, drop } = diffShard(mirror, shard, n, INDEX_SHARDS);
          for (const e of drop) if ((this.book.wallets.get(e)?.rev ?? 0) > 0) this.book.drop(e);
          for (let i = 0; i < load.length; i += 16) await Promise.all(load.slice(i, i + 16).map((e) => this.loadWallet(e, shard[e]).catch(() => {})));
        }
      }
      this.revsSeen = revs;
    }
    if (now - this.legacyAt >= legacyMs) {
      this.legacyAt = now;
      const legacy = await this.store.load<string[]>(this.cfg.legacyIndexKey, []).catch(() => [] as string[]);
      if (!Array.isArray(legacy) || !legacy.length) return;
      // A shard entry first (so the wallet is never unindexed), then out of the old list in one write.
      const moved: string[] = [];
      for (let i = 0; i < legacy.length; i += 16) {
        await Promise.all(legacy.slice(i, i + 16).map(async (raw) => {
          const entry = this.cfg.legacyEntry(String(raw));
          if (!entry) { moved.push(raw); return; }
          const rev = await this.touch(entry).catch(() => 0);
          if (!rev) return;
          await this.loadWallet(entry, rev).catch(() => {});
          moved.push(raw);
          this.stats.migrated++;
        }));
      }
      if (moved.length) {
        const gone = new Set(moved);
        await this.store.mutate<string[], void>(this.cfg.legacyIndexKey, () => [], (cur) => (cur.some((x) => gone.has(x)) ? { next: cur.filter((x) => !gone.has(x)), result: undefined } : { result: undefined })).catch(() => {});
      }
    }
  }

  /** Start a background sync if none is running (the tick never waits for one). */
  kickSync(): Promise<void> {
    if (!this.syncing) this.syncing = this.sync(this.now()).catch(() => { /* store down: keep watching the mirror */ }).finally(() => { this.syncing = null; });
    return this.syncing;
  }
  /** Tests / bench: wait for the running sync. */
  async settle(): Promise<void> { while (this.syncing) await this.syncing; }

  // ── evaluation ──────────────────────────────────────────────────────────────────────────────────────
  private async write(entry: string, token: string | null, pm: PriceMcap | undefined): Promise<void> {
    if (this.writing.has(entry)) { if (token && pm) this.writing.set(entry, { token, pm }); return; }
    this.writing.set(entry, null);
    try {
      const mirror = this.book.wallets.get(entry);
      const peaks = new Map((mirror?.orders ?? []).filter((o) => o.peak).map((o) => [o.id, o.peak!]));
      const wasArmed = new Set((mirror?.orders ?? []).filter((o) => o.status === "armed").map((o) => o.id));
      const wasFired = new Set((mirror?.orders ?? []).filter((o) => o.status === "triggered").map((o) => o.id));
      const now = this.now();
      const res = await this.store.mutate<ConditionOrder[], { fired: ConditionOrder[]; cur: ConditionOrder[]; wrote: boolean }>(this.cfg.walletKey(entry), () => [], (cur) => {
        for (const o of cur) if (o.status === "armed" && (peaks.get(o.id) || 0) > (o.peak || 0)) o.peak = peaks.get(o.id);
        const p = token === null ? undefined : effectivePm(cur, token, pm);
        const r = tickWallet(cur, (t) => (token !== null && t === token ? p : undefined), now);
        return r.changed ? { next: cur, result: { fired: r.fired, cur, wrote: true } } : { result: { fired: r.fired, cur, wrote: false } };
      });
      if (res.wrote) this.stats.casWrites++;
      this.book.set(entry, structuredClone(res.cur));
      const st = this.book.wallets.get(entry);
      if (st && res.wrote) st.peakWrittenAt = now;
      for (const o of res.fired) { this.stats.triggered++; this.cfg.alert?.(o); }
      for (const o of res.cur) {
        if (!((wasArmed.has(o.id) && o.status !== "armed") || (wasFired.has(o.id) && o.status === "expired"))) continue;
        if (o.status === "expired") this.stats.expired++;
        this.cfg.publishOrder?.(o);
      }
      // Nothing active any more (all expired): unindex it now, conditionally (a place meanwhile wins).
      if (st && !res.cur.some(isActive) && st.rev > 0) {
        const rev = st.rev;
        this.book.drop(entry);
        if (!(await this.removeIf(entry, rev).catch(() => false))) this.book.set(entry, res.cur, 0);
      }
    } finally {
      const next = this.writing.get(entry);
      this.writing.delete(entry);
      if (next) void this.evaluate(entry, next.token, next.pm);
    }
  }

  private async evaluate(entry: string, token: string, pm: PriceMcap): Promise<void> {
    const st = this.book.wallets.get(entry);
    if (!st) return;
    const now = this.now();
    const p = effectivePm(st.orders, token, pm);
    const d = decide(st.orders, token, p, now);
    if (mustWrite(d, st, now)) return this.write(entry, token, pm);
    if (d.peak && p) for (const o of st.orders) if (o.status === "armed" && o.kind === "trailing" && o.token.toLowerCase() === token && p.price > (o.peak || 0)) o.peak = p.price;
  }

  /** One price for one token: publish it, then evaluate only that token's wallets. */
  async onPrice(chain: string, token: string, pm: PriceMcap, seenAt = this.now()): Promise<void> {
    const t = token.toLowerCase();
    if (pm.price > 0) this.cfg.publishPrice?.(chain, t, pm, seenAt);
    await Promise.all(this.book.walletsFor(chain, t).map((e) => this.evaluate(e, t, pm).catch(() => {})));
  }

  /** "chain|token" keys with an armed PRICE order (DCA rounds are time-based and need no price). */
  pricedTokens(): string[] {
    const out: string[] = [];
    for (const k of this.book.tokens()) {
      const [chain, token] = k.split("|");
      const need = this.book.walletsFor(chain, token).some((e) => this.book.wallets.get(e)?.orders.some((o) => o.status === "armed" && o.kind !== "dca" && o.token.toLowerCase() === token));
      if (need) out.push(k);
    }
    return out;
  }

  private async upkeepSlices(entry: string, now: number): Promise<void> {
    const res = await this.store.mutate<ConditionOrder[], { due: ConditionOrder[]; cur: ConditionOrder[] }>(this.cfg.walletKey(entry), () => [], (cur) => {
      const r = sliceUpkeep(cur, now);
      return r.changed ? { next: cur, result: { due: r.due, cur } } : { result: { due: [], cur } };
    });
    this.book.set(entry, structuredClone(res.cur));
    for (const o of res.due) { this.cfg.sliceDue?.(o); this.cfg.publishOrder?.(o); }
  }

  /** One watcher pass: background sync, one price read per token, then time-based expiries. */
  async tick(): Promise<{ wallets: number; evaluated: number; triggered: number; expired: number }> {
    void this.kickSync();
    const before = { t: this.stats.triggered, e: this.stats.expired };
    if (this.ticking) return { wallets: this.book.activeWallets, evaluated: this.book.armed, triggered: 0, expired: 0 };
    this.ticking = true;
    try {
      const keys = new Set([...this.pricedTokens(), ...(this.cfg.listened?.() ?? [])]);
      await Promise.all([...keys].map(async (k) => {
        const [chain, token] = k.split("|");
        const q = await this.cfg.price(chain, token).catch(() => null);
        this.stats.polls++;
        if (q && q.price > 0) await this.onPrice(chain, token, q, this.now());
      }));
      const now = this.now();
      const due: Promise<void>[] = [];
      // armed AND fired-but-not-executed orders past their deadline (a fired one was never swept: "triggered" forever)
      for (const [entry, st] of this.book.wallets) if (st.orders.some((o) => isActive(o) && now >= o.expiresAt)) due.push(this.write(entry, null, undefined).catch(() => {}));
      // TWAP / DCA slices: one alert per due round, and an overdue TWAP slice skipped (lib/live/twap.ts sliceUpkeep)
      for (const [entry, st] of this.book.wallets) if (st.orders.some((o) => sliceNeedsAlert(o, now))) due.push(this.upkeepSlices(entry, now).catch(() => {}));
      await Promise.all(due);
      return { wallets: this.book.activeWallets, evaluated: this.book.armed, triggered: this.stats.triggered - before.t, expired: this.stats.expired - before.e };
    } finally {
      this.ticking = false;
    }
  }
}
