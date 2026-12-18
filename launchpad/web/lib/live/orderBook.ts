// Pure pieces of the EVENT-DRIVEN order watcher (no I/O, no server-only; unit-tested in
// scripts/order-book.test.mjs). lib/server/live/watcher.ts drives them.
//
// The old watcher re-read EVERY wallet's orders from KV and re-priced every armed token on each
// 250 ms tick: O(orders x polls), and its single index blob kept only the newest 2,000 wallets, so
// wallet 2,001's orders silently never fired. Here the watcher keeps an in-memory mirror of the
// armed orders keyed by (chain, token); a price event for one token evaluates only that token's
// orders (O(events)), and the store index is sharded (no cap) with a revision per wallet so a sync
// reads only the wallets that changed.
import type { ConditionOrder } from "./conditionTypes";
import { tickWallet, type PriceMcap } from "./conditionWatch";

/** Index shards: `<prefix>:ix:<n>` blobs of {entry: rev}. 32 keeps each blob small at 10k+ wallets. */
export const INDEX_SHARDS = 32;

/** FNV-1a: stable shard for a wallet entry ("chain|maker"). */
export function shardOf(entry: string, n = INDEX_SHARDS): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < entry.length; i++) {
    h ^= entry.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % n;
}

/** The revs blob is one number per shard; a shard whose number moved has a changed entry. */
export function changedShards(seen: readonly number[] | null, now: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < now.length; i++) if (!seen || seen[i] !== now[i]) out.push(i);
  return out;
}

/** Entries of a shard whose rev differs from what the mirror holds (new or changed), and the ones gone. */
export function diffShard(mirror: ReadonlyMap<string, number>, shard: Readonly<Record<string, number>>, shardNo: number, n = INDEX_SHARDS): { load: string[]; drop: string[] } {
  const load: string[] = [];
  const drop: string[] = [];
  for (const [e, rev] of Object.entries(shard)) if (mirror.get(e) !== rev) load.push(e);
  for (const e of mirror.keys()) if (shardOf(e, n) === shardNo && !(e in shard)) drop.push(e);
  return { load, drop };
}

/** Trailing peaks are persisted at most this often per wallet (a pumping token would otherwise write per swap). */
export const PEAK_WRITE_MS = 5_000;

export interface WalletState { chain: string; maker: string; orders: ConditionOrder[]; rev: number; peakWrittenAt: number }

/** What one price event would change in a wallet (decided on a clone; the caller writes through CAS). */
export interface Decision { fire: boolean; expire: boolean; peak: boolean }

export function decide(orders: readonly ConditionOrder[], token: string | null, pm: PriceMcap | undefined, now: number): Decision {
  const clone = structuredClone(orders as ConditionOrder[]);
  const before = new Map(clone.map((o) => [o.id, o.peak || 0]));
  const r = tickWallet(clone, (t) => (token === null || t === token ? pm : undefined), now);
  let peak = false;
  for (const o of clone) if (o.status === "armed" && (o.peak || 0) > (before.get(o.id) || 0)) peak = true;
  return { fire: r.fired.length > 0, expire: r.expired > 0, peak };
}

/** Is a write worth it: a fire or an expiry always; a new trailing peak at most every PEAK_WRITE_MS. */
export const mustWrite = (d: Decision, w: Pick<WalletState, "peakWrittenAt">, now: number): boolean =>
  d.fire || d.expire || (d.peak && now - w.peakWrittenAt >= PEAK_WRITE_MS);

/** The watcher's mirror: wallets by entry, and which wallets hold armed orders on each (chain|token). */
export class OrderBook {
  readonly wallets = new Map<string, WalletState>();
  private byToken = new Map<string, Set<string>>();

  /** Replace a wallet's orders (from a store read or a CAS result). Keeps the peak-write clock. */
  set(entry: string, orders: ConditionOrder[], rev?: number): void {
    const [chain, maker] = entry.split("|");
    const prev = this.wallets.get(entry);
    this.unlink(entry);
    const w: WalletState = { chain, maker, orders, rev: rev ?? prev?.rev ?? 0, peakWrittenAt: prev?.peakWrittenAt ?? 0 };
    this.wallets.set(entry, w);
    for (const o of orders) {
      if (o.status !== "armed") continue;
      const k = `${chain}|${o.token.toLowerCase()}`;
      (this.byToken.get(k) ?? this.byToken.set(k, new Set()).get(k)!).add(entry);
    }
  }
  drop(entry: string): void {
    this.unlink(entry);
    this.wallets.delete(entry);
  }
  private unlink(entry: string) {
    const w = this.wallets.get(entry);
    if (!w) return;
    for (const o of w.orders) {
      const k = `${w.chain}|${o.token.toLowerCase()}`;
      const s = this.byToken.get(k);
      if (!s) continue;
      s.delete(entry);
      if (!s.size) this.byToken.delete(k);
    }
  }
  /** Wallet entries with an armed order on this token. */
  walletsFor(chain: string, token: string): string[] {
    return [...(this.byToken.get(`${chain}|${token.toLowerCase()}`) ?? [])];
  }
  /** Every (chain|token) with an armed order. */
  tokens(): string[] {
    return [...this.byToken.keys()];
  }
  revs(): Map<string, number> {
    return new Map([...this.wallets].map(([e, w]) => [e, w.rev]));
  }
  get armed(): number {
    let n = 0;
    for (const w of this.wallets.values()) for (const o of w.orders) if (o.status === "armed") n++;
    return n;
  }
  /** Wallets with an armed or triggered order (the boot's fast/idle cadence reads this). */
  get activeWallets(): number {
    let n = 0;
    for (const w of this.wallets.values()) if (w.orders.some((o) => o.status === "armed" || o.status === "triggered")) n++;
    return n;
  }
}
