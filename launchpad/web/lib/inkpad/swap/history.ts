// The trades of a token that was not launched here, read backwards from the newest: half an hour first, then further and
// further back, until there are enough of them or a day is covered. Straight from the chain's logs, by the visitor's own
// browser: nothing of it passes through the site's server.
//
// Pure but for the questions it is handed. Tested in scripts/inkpad-market.test.mjs.
import type { Ask } from "./receipt";
import { askFor, rowsIn, TOPIC, type Log, type Market, type Row } from "./rows";

const STEPS = [1_800, 5_400], MOST = 9_000, DAY = 86_400, LEAST = 60;
const hex = (n: number) => `0x${n.toString(16)}`;
type Found = Log & { transactionHash: string; blockNumber: string; logIndex: string };

/** `onRows`: what one stretch held, oldest first, and the second its list now reaches back to. Resolves with that second. */
export async function readBack(node: Ask, token: string, markets: readonly Market[], o: {
  /** the newest block and its time */ head: { block: number; time: number }; /** stop once there are this many */ want: number; /** the second of its first pool */ born?: number | null;
  ours?: ReadonlySet<string>; alive: () => boolean; onRows: (rows: Row[], since: number) => void;
}): Promise<number> {
  const asks = [...askFor(markets, token), { address: token, topics: [TOPIC.transfer] }], timeAt = (block: number) => o.head.time - (o.head.block - block);
  const end = Math.max(1, o.head.block - DAY, o.born ? o.head.block - (o.head.time - o.born) - 5 : 0);
  let to = o.head.block, found = 0, span = STEPS[0], again = 0;
  for (let turn = 0; to >= end && found < o.want && o.alive(); turn++) {
    const from = Math.max(end, to - span + 1);
    let logs: Found[];
    try { logs = (await Promise.all(asks.map((q) => node("eth_getLogs", [{ ...q, fromBlock: hex(from), toBlock: hex(to) }])))).flat() as Found[]; again = 0; }
    catch (e) {
      const x = e as { said?: boolean; status?: number; message?: string }, hurried = x.status === 429 || /rate|too many requests|capacity|throttl/i.test(x.message ?? "");
      // (a stretch with more in it than the node hands out at a time)
      if (x.said && !hurried && span > LEAST) { span = Math.max(LEAST, Math.floor(span / 4)); continue; }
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
    to = from - 1;
    // few trades here: a longer stretch next time; many: no longer than what they came in
    span = Math.min(MOST, rows.length * 3 > o.want ? span : turn + 1 < STEPS.length ? STEPS[turn + 1] : MOST);
  }
  return timeAt(to + 1);
}
