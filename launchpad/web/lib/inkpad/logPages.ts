/** Ink's explorer answers at most 1,000 logs per call, the OLDEST in the range (measured 2026-12-18), and does not say that
 *  it stopped. Read on from the last block seen, which the limit may have cut in the middle, and drop the overlap. A node
 *  without the limit gives everything in its first answer and costs no second call (unless that is exactly 1,000). */
export const LOG_PAGE = 1000;
export interface PagedLog { blockNumber: string; transactionHash: string; logIndex: string }

export async function pagedLogs<T extends PagedLog>(ask: (from: bigint) => Promise<T[]>, from: bigint, to: bigint): Promise<T[]> {
  const out = await ask(from);
  if (out.length !== LOG_PAGE) return out;
  const idOf = (l: T) => `${l.transactionHash}:${BigInt(l.logIndex)}`;
  const seen = new Set(out.map(idOf));
  let last = out.slice();
  while (last.length === LOG_PAGE) {
    const first = BigInt(last[0].blockNumber), tail = BigInt(last[last.length - 1].blockNumber);
    const next = tail > first ? tail : tail + 1n; // one block alone filled the page: go past it, or this never ends
    if (next > to) break;
    last = await ask(next);
    for (const l of last) { const k = idOf(l); if (!seen.has(k)) { seen.add(k); out.push(l); } }
  }
  return out;
}
