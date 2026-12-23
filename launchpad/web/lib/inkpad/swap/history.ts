// The trades of a token that was not launched here, read backwards from the newest: ten minutes first, then as far as the
// missing ones should reach at that rate, until there are enough of them or a day is covered. Straight from the chain's
// logs, by the visitor's own browser: nothing of it passes through the site's server.
//
// Pure but for the questions it is handed. Tested in scripts/inkpad-market.test.mjs.
import type { Ask } from "./receipt";
import { askFor, rowsIn, TOPIC, type Log, type Market, type Row } from "./rows";

/** In blocks: the first stretch, how far the first two reach together at most, the longest of all and the shortest. (Half an
 *  hour of a busy token's logs weighs 1 MB and more.) */
const FIRST = 600, SECOND = 7_200, MOST = 9_000, LEAST = 60, DAY = 86_400;
const hex = (n: number) => `0x${n.toString(16)}`;
type Found = Log & { transactionHash: string; blockNumber: string; logIndex: string };

/** `onRows`: what one stretch held, oldest first, and the second its list now reaches back to. Resolves with that second.
 *  `first`: once there are this many (what a page shows) it waits for `later` before it reads the rest. */
export async function readBack(node: Ask, token: string, markets: readonly Market[], o: {
  /** the newest block and its time */ head: { block: number; time: number }; /** stop once there are this many */ want: number; /** the second of its first pool */ born?: number | null; /** no further back than this block */ least?: number; first?: number; later?: () => Promise<unknown>;
  ours?: ReadonlySet<string>; alive: () => boolean; onRows: (rows: Row[], since: number) => void;
}): Promise<number> {
  const asks = [...askFor(markets, token), { address: token, topics: [TOPIC.transfer] }], timeAt = (block: number) => o.head.time - (o.head.block - block);
  const end = Math.max(1, o.head.block - DAY, o.least ?? 0, o.born ? o.head.block - (o.head.time - o.born) - 5 : 0);
  let to = o.head.block, found = 0, span = FIRST, most = MOST, again = 0, want = Math.min(o.first ?? o.want, o.want);
  for (let turn = 0; to >= end && found < o.want && o.alive(); turn++) {
    const from = Math.max(end, to - span + 1);
    let logs: Found[];
    try { logs = (await Promise.all(asks.map((q) => node("eth_getLogs", [{ ...q, fromBlock: hex(from), toBlock: hex(to) }])))).flat() as Found[]; again = 0; }
    catch (e) {
      const x = e as { said?: boolean; status?: number; message?: string }, hurried = x.status === 429 || /rate|too many requests|capacity|throttl/i.test(x.message ?? "");
      // (a stretch with more in it than the node hands out at a time)
      if (x.said && !hurried && span > LEAST) { span = most = Math.max(LEAST, Math.floor(span / 4)); continue; }
      if (++again > 4) throw e;
      await new Promise((r) => setTimeout(r, 400 * again));
      continue;
    }
    if (!o.alive()) break;
    const by = new Map<string, Found[]>();
    for (const l of logs) { const t = by.get(l.transactionHash); if (t) t.push(l); else by.set(l.transactionHash, [l]); }
    const rows = [...by.values()].filter((t) => t.some((l) => l.topics[0] !== TOPIC.transfer)).map((t) => t.sort((a, b) => Number(a.logIndex) - Number(b.logIndex)))
      .sort((a, b) => Number(a[0].blockNumber) - Number(b[0].blockNumber) || Number(a[0].logIndex) - Number(b[0].logIndex))
      .flatMap((t) => rowsIn({ hash: t[0].transactionHash, time: t[0].blockTimestamp ? Number(t[0].blockTimestamp) : timeAt(Number(t[0].blockNumber)), logs: t }, token, markets, o.ours));
    found += rows.length;
    o.onRows(rows, timeAt(from));
    const read = to - from + 1;
    to = from - 1;
    most = Math.min(MOST, most * 4); // (a length that was refused is not asked for again at once)
    if (found >= want && want < o.want && to >= end) { want = o.want; await o.later?.(); }
    // as long as the missing ones should need at this rate, and a little more; long where next to nothing is traded
    span = Math.min(most, turn ? MOST : SECOND - FIRST, Math.max(FIRST, rows.length ? Math.ceil(((want - found) * 1.2 * read) / rows.length) : MOST));
  }
  return timeAt(to + 1);
}
