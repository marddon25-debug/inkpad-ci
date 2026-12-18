import "server-only";
// Sharded wallet index for the order watchers, replacing one `<prefix>-index` array blob that kept
// only the newest 2,000 wallets (`.slice(-2000)`): at 2,001 wallets the oldest wallet's orders
// silently stopped being watched. Here:
//   `<prefix>:ix:<n>`  {entry: rev} for the wallets hashed to shard n (lib/live/orderBook.ts shardOf)
//   `<prefix>:revs`    number[INDEX_SHARDS], the newest rev written to each shard
// A user action (place / cancel / consume) bumps its wallet's rev, so a watcher polling the one
// small revs blob learns WHICH shard changed, then which wallet: a sync reads only what moved.
// Removal is conditional on the rev it saw, so a prune can never drop a wallet that just placed.
import { kvMutate } from "@/lib/server/kv";
import { INDEX_SHARDS, shardOf } from "@/lib/live/orderBook";

const shardKey = (prefix: string, n: number) => `${prefix}:ix:${n}`;
const revsKey = (prefix: string) => `${prefix}:revs`;
const emptyRevs = () => Array.from({ length: INDEX_SHARDS }, () => 0);

/** Uncached read (kvLoad's 3 s cache would hide another machine's write). */
const fresh = <T>(key: string, empty: () => T): Promise<T> => kvMutate<T, T>(key, empty, (cur) => ({ result: cur }));

// Revs bumps are COALESCED per process (one CAS for every shard touched in a 25 ms window) and never fail
// the caller: a bump that loses repeatedly is retried in the background, and the watcher also re-reads
// every shard once a minute, so a lost bump delays the OTHER machine's view, never the order itself.
// (2026-10-29, 25 parallel placements: one CAS per placement exhausted its retries and answered 503 for
// an order that had already been stored.)
const pendingRevs = new Map<string, { shards: Map<number, number>; flush: Promise<void> | null; backoff: number }>();
function bumpRevs(prefix: string, n: number, rev: number): Promise<void> {
  const q = pendingRevs.get(prefix) ?? pendingRevs.set(prefix, { shards: new Map(), flush: null, backoff: 25 }).get(prefix)!;
  q.shards.set(n, Math.max(rev, q.shards.get(n) || 0));
  if (!q.flush) {
    q.flush = new Promise<void>((resolve) => {
      const run = () => {
        const batch = new Map(q.shards);
        q.shards.clear();
        kvMutate<number[], void>(revsKey(prefix), emptyRevs, (cur) => {
          const next = cur.length === INDEX_SHARDS ? cur : emptyRevs();
          for (const [i, r] of batch) next[i] = Math.max(r, (next[i] || 0) + 1);
          return { next, result: undefined };
        }).then(
          () => { q.backoff = 25; if (q.shards.size) setTimeout(run, 25); else { q.flush = null; resolve(); } },
          () => {
            for (const [i, r] of batch) q.shards.set(i, Math.max(r, q.shards.get(i) || 0));
            q.backoff = Math.min(5_000, q.backoff * 2);
            setTimeout(run, q.backoff);
            resolve(); // the caller is not held up by a contended bump
          },
        );
      };
      setTimeout(run, 25);
    });
  }
  return q.flush;
}

/** Record that `entry` ("chain|maker") changed (adds it when new). Returns the rev written. */
export async function indexTouch(prefix: string, entry: string): Promise<number> {
  const n = shardOf(entry);
  const rev = await kvMutate<Record<string, number>, number>(shardKey(prefix, n), () => ({}), (cur) => {
    const r = Math.max(Date.now(), (cur[entry] || 0) + 1);
    cur[entry] = r;
    return { next: cur, result: r };
  });
  await bumpRevs(prefix, n, rev);
  return rev;
}

/** Drop `entry` only while it still carries `rev` (no place/cancel landed since the caller read it). */
export async function indexRemoveIf(prefix: string, entry: string, rev: number): Promise<boolean> {
  const n = shardOf(entry);
  const gone = await kvMutate<Record<string, number>, boolean>(shardKey(prefix, n), () => ({}), (cur) => {
    if (!(entry in cur) || cur[entry] !== rev) return { result: false };
    delete cur[entry];
    return { next: cur, result: true };
  });
  // Not awaited: the bump is coalesced and retried on its own; awaiting it cost ~25 ms per prune (a cold boot that
  // prunes thousands of wallets stalled for tens of seconds).
  if (gone) void bumpRevs(prefix, n, Date.now());
  return gone;
}

export const indexRevs = async (prefix: string): Promise<number[]> => {
  const r = await fresh<number[]>(revsKey(prefix), emptyRevs);
  return r.length === INDEX_SHARDS ? r : emptyRevs();
};
export const indexShard = (prefix: string, n: number): Promise<Record<string, number>> => fresh<Record<string, number>>(shardKey(prefix, n), () => ({}));
