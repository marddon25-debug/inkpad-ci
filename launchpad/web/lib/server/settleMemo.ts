// One answer per trade per second, shared by every poll of it: a busy launch with many buyers polling route-deliver /
// route-sell costs one Relay + RPC check per trade per second, not one per request. Only "pending" answers are reused;
// a settled answer is cheap to recompute (the idempotent path short-circuits) and must never go stale.
const memo = new Map<string, { at: number; p: Promise<unknown> }>();
const TTL_MS = 1_000;

export function settleOnce<T extends { status?: string }>(key: string, run: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = memo.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.p as Promise<T>;
  const p = run();
  memo.set(key, { at: now, p });
  p.then((v) => { if (v?.status !== "pending") memo.delete(key); }, () => memo.delete(key));
  if (memo.size > 5_000) for (const [k, v] of memo) if (now - v.at >= TTL_MS) memo.delete(k);
  return p;
}
