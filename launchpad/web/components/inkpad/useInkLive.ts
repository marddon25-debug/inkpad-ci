"use client";
// Trades within a second or two of landing. The site's own list comes through its server and the CDN and is some seconds old
// by then; the chain's nodes say what happened in the last block. The visitor's browser asks them itself, while the page is
// on screen: one small question every second and a half, and the receipt of each trade it finds. Where more has happened
// than can be asked for one by one (the page was away for a while), that stretch is read out of the logs, as the past trades
// are. Landed trades only.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { INK_SPARE, ownNode } from "@/lib/inkpad/nodes";
import { askAt, firstNode } from "@/lib/inkpad/swap/ask";
import { readBack } from "@/lib/inkpad/swap/history";
import type { Route } from "@/lib/inkpad/swap/route";
import { askFor, rowsIn, type Log, type Market, type Row } from "@/lib/inkpad/swap/rows";
import { HOUSES } from "@/lib/inkpad/swap/houses";
import { UNI_ROUTER } from "@/lib/inkpad/oneStep";
import { inkChain } from "./inkChain";

const LAP_MS = 1_500, BACK = 90, OVERLAP = 3, FAR = 3_000, AT_ONCE = 12, WANT = 300, KEEP = 2_000;
/** The number of the newest block is asked for at first, after this long without an answer, and beside every 20th lap. */
const LATE_MS = 60_000, HEAD_EVERY = 20;
const hex = (n: number) => `0x${n.toString(16)}`;
interface Receipt { status: string; from: string; logs: Log[] }

/** The contracts that only pass tokens on, so that a trade is written to the wallet behind them. */
export function ours(): Set<string> {
  const c = inkChain()?.contracts as Record<string, unknown> | undefined;
  return new Set([UNI_ROUTER, ...Object.values(HOUSES).map((h) => h.router), ...Object.values(c ?? {}).filter((a): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a))].map((a) => a.toLowerCase()));
}

interface Seen { of: string | null; rows: readonly Row[]; begins: number }
/** `markets` null: not known yet. `alone`: no list of the site's own stands beside it, so all that was missed is read, however
 *  long the page was away. `add`: a trade whose receipt the page has already. `begins`: the second from which on these rows
 *  are all there are, once they no longer follow on what the page had read before them; 0 = they do. */
export function useInkLive(token: string | null, markets: readonly Market[] | null, alone = false): { rows: readonly Row[]; add: (r: Row[]) => void; begins: number } {
  const [got, setGot] = useState<Seen>({ of: null, rows: [], begins: 0 });
  const add = useCallback((r: Row[]) => {
    if (r.length) setGot((p) => {
      const old = p.of === token ? p : NONE, has = new Set(old.rows.map((x) => x.txHash.toLowerCase())), fresh = r.filter((x) => !has.has(x.txHash.toLowerCase())), rows = [...old.rows, ...fresh];
      return !fresh.length ? p : rows.length > KEEP ? { of: token, rows: rows.slice(-KEEP), begins: rows[rows.length - KEEP].time } : { of: token, rows, begins: old.begins };
    });
  }, [token]);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    seen.current = new Set();
    if (!token || !markets?.length) return;
    const first = firstNode(), nodes = (ownNode(first) ? [first] : INK_SPARE.slice(0, 2)).map((u) => askAt(u, 6_000)), asks = askFor(markets, token), pass = ours();
    let dead = false, timer = 0, at = 0, heard = 0, broke = 0, turn = 0, laps = 0;
    /** the first block that is still to be read; 0 = not begun. And a block whose time is known. */
    let from = 0, head = { block: 0, time: 0 };
    const timeAt = (block: number) => head.time + (block - head.block);
    const lap = async () => {
      if (dead || document.visibilityState === "hidden") return;
      // (one at a time: a lap that a sleeping phone held up comes back beside the one begun since, and ends there)
      const mine = ++turn, over = () => dead || mine !== turn, node = nodes[broke % nodes.length];
      window.clearTimeout(timer);
      at = Date.now();
      const look = async () => { const h = (await node("eth_getBlockByNumber", ["latest", false])) as { number: string; timestamp: string }; if (!over()) head = { block: Number(h.number), time: Number(h.timestamp) }; };
      const stretch = async (to: number) => {
        const rows: Row[] = [], back = await readBack(node, token, markets, { head: { block: to, time: timeAt(to) }, want: WANT, least: from, ours: pass, alive: () => !over(), onRows: (r) => { rows.unshift(...r); } });
        if (over()) return;
        for (const r of rows) seen.current.add(r.txHash);
        // (more than a page wants to know: from here on these are its trades)
        if (back > timeAt(from)) setGot({ of: token, rows, begins: back }); else add(rows);
        from = to + 1 - OVERLAP;
      };
      try {
        const late = at - heard > LATE_MS, was = head.block;
        if (late) {
          await look();
          if (over()) return;
          // (just opened, or away for long: the site's list has what is older)
          if (!from || (!alone && head.block - from > FAR)) from = Math.max(0, head.block - BACK);
        }
        if (late && head.block - from > BACK) await stretch(head.block);
        else {
          const [logs] = await Promise.all([
            Promise.all(asks.map((q) => node("eth_getLogs", [{ ...q, fromBlock: hex(from), toBlock: "latest" }]))).then((x) => x.flat() as (Log & { transactionHash: string; blockNumber: string })[]),
            !late && ++laps % HEAD_EVERY === 0 ? look() : null,
          ]);
          if (over()) return;
          const fresh = [...new Map(logs.filter((l) => !seen.current.has(l.transactionHash)).map((l) => [l.transactionHash, l])).values()], top = logs.reduce((n, l) => Math.max(n, Number(l.blockNumber)), 0);
          if (fresh.length > AT_ONCE) await stretch(top);
          else {
            const rows = await Promise.all(fresh.map(async (l) => {
              const r = (await node("eth_getTransactionReceipt", [l.transactionHash]).catch(() => null)) as Receipt | null;
              if (!r) return null; // (that node is a moment behind itself: asked again on the next lap)
              seen.current.add(l.transactionHash);
              return r.status === "0x1" ? rowsIn({ hash: l.transactionHash, from: r.from, time: l.blockTimestamp ? Number(l.blockTimestamp) : timeAt(Number(l.blockNumber)), logs: r.logs }, token, markets, pass) : [];
            }));
            if (over()) return;
            add(rows.flatMap((x) => x ?? []));
            // (`was`: a head that is older than this lap's answers, so that nothing between the two is passed by)
            from = Math.min(Math.max(from, top + 1 - OVERLAP, was + 1 - OVERLAP), ...fresh.filter((_, i) => !rows[i]).map((l) => Number(l.blockNumber)));
          }
        }
        if (over()) return;
        broke = 0;
        heard = Date.now();
      } catch { if (!over()) broke++; }
      if (!over()) timer = window.setTimeout(() => void lap(), broke ? Math.min(15_000, LAP_MS * 2 ** broke) : LAP_MS);
    };
    const back = () => { if (document.visibilityState === "visible" && Date.now() - at >= LAP_MS) void lap(); };
    document.addEventListener("visibilitychange", back);
    void lap();
    return () => { dead = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); };
  }, [token, markets, alone, add]);
  return got.of === token ? { rows: got.rows, add, begins: got.begins } : { rows: NONE.rows, add, begins: 0 };
}
const NONE: Seen = { of: null, rows: [], begins: 0 };

/** How a token launched here is traded: over its curve or in its pool. null = not read yet; none = in a coin that ETH does
 *  not reach. `open`: its pool is open (a curve that fills up closes, and the way changes). */
export function useInkWays(token: string | null, open: boolean | undefined): { ways: readonly Route[] | null; again: () => void } {
  const [found, setFound] = useState<{ of: string; ways: readonly Route[] } | null>(null), [turn, setTurn] = useState(0), was = useRef(open);
  // (only a curve that closes while the page is open changes the way; a row that comes in and says "open" changes nothing)
  useEffect(() => { if (was.current === false && open === true) setTurn((n) => n + 1); was.current = open; }, [open]);
  useEffect(() => {
    if (!token) return;
    let dead = false, timer = 0;
    const look = (n: number) => {
      import("@/lib/inkpad/swap/client").then((m) => m.padWays(token as Address, turn > 0 && n === 0))
        .then((ways) => { if (!dead) setFound((p) => (p?.of === token && JSON.stringify(p.ways) === JSON.stringify(ways) ? p : { of: token, ways })); }, () => { if (!dead) timer = window.setTimeout(() => look(n + 1), Math.min(8_000, 700 * 2 ** n)); });
    };
    look(0);
    return () => { dead = true; window.clearTimeout(timer); };
  }, [token, turn]);
  return { ways: found && found.of === token ? found.ways : null, again: useCallback(() => setTurn((n) => n + 1), []) };
}
