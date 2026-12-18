// The last block at or before a timestamp, for a chain like Arc that makes ~2 blocks/s and packs several blocks
// into one second. Same answer as a plain bisection over [estimate - 20k, head], in far fewer reads: each step
// interpolates where second `ts + 1` begins between the two bracketing blocks (block times are near-uniform, so it
// lands within a few blocks), and falls back to halving whenever a guess fails to halve the range twice running
// (which keeps the worst case at bisection's). Measured 2026-11-02 on Arc mainnet, targets 1 min to 2 days back:
// 17-22 sequential RPC reads → 5-6, same block every time. On a cold token page each read is a round trip the
// visitor waits for, and under Arc RPC throttling each costs far more.
export interface BlockReader {
  getBlockNumber(): Promise<bigint>;
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
}

export async function blockAtOrBefore(pub: BlockReader, ts: bigint): Promise<bigint> {
  const headN = await pub.getBlockNumber();
  const head = await pub.getBlock({ blockNumber: headN });
  if (head.timestamp <= ts) return headN;
  // Arc makes ~2 blocks/s; start from an estimate to keep the search short.
  const est = headN - (head.timestamp - ts) * 2n;
  let lo = est > 20_000n ? est - 20_000n : 0n;
  let tlo = (await pub.getBlock({ blockNumber: lo })).timestamp;
  // (as before: block 0 is assumed to be at or before ts)
  if (tlo > ts) { lo = 0n; tlo = 0n; }
  // Invariant: block `lo` is at or before ts, block `up` (timestamp `tup`) is after it; the answer is in [lo, up - 1].
  let up = headN;
  let tup = head.timestamp;
  let misses = 0;
  while (lo < up - 1n) {
    const span = up - 1n - lo;
    let mid: bigint;
    if (misses < 2 && tup > tlo) {
      mid = lo + ((ts + 1n - tlo) * (up - lo)) / (tup - tlo) - 1n;
      if (mid <= lo) mid = lo + 1n;
      if (mid >= up) mid = up - 1n;
    } else {
      mid = (lo + up) / 2n;
      misses = 0;
    }
    const t = (await pub.getBlock({ blockNumber: mid })).timestamp;
    if (t <= ts) { lo = mid; tlo = t; } else { up = mid; tup = t; }
    if (up - 1n - lo > span / 2n) misses++; else misses = 0;
  }
  return lo;
}
