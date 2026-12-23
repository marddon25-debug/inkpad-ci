"use client";
// Trades within a second or two of landing. The site's own list comes through its server and the CDN and is some seconds old
// by then; the chain's nodes say what happened in the last block. The visitor's browser asks them itself, while the page is
// on screen: one small question every second and a half, and the receipt of each trade it finds. Landed trades only.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { INK_SPARE, ownNode } from "@/lib/inkpad/nodes";
import { askAt, firstNode } from "@/lib/inkpad/swap/ask";
import type { Route } from "@/lib/inkpad/swap/route";
import { askFor, rowsIn, type Log, type Market, type Row } from "@/lib/inkpad/swap/rows";
import { UNI_ROUTER } from "@/lib/inkpad/oneStep";
import { inkChain } from "./inkChain";

const LAP_MS = 1_500, BACK = 90, OVERLAP = 3, FAR = 3_000, AT_ONCE = 12, KEEP = 300;
const hex = (n: number) => `0x${n.toString(16)}`;
interface Head { number: string; timestamp: string }
interface Receipt { status: string; from: string; logs: Log[] }

/** The contracts that only pass tokens on, so that a trade is written to the wallet behind them. */
export function ours(): Set<string> {
  const c = inkChain()?.contracts as Record<string, unknown> | undefined;
  return new Set([UNI_ROUTER, ...Object.values(c ?? {}).filter((a): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a))].map((a) => a.toLowerCase()));
}

/** `markets` null: not known yet. `add`: a trade whose receipt the page has already. */
export function useInkLive(token: string | null, markets: readonly Market[] | null): { rows: readonly Row[]; add: (r: Row[]) => void } {
  const [rows, setRows] = useState<{ of: string | null; rows: readonly Row[] }>({ of: null, rows: [] });
  const add = useCallback((r: Row[]) => {
    if (r.length) setRows((p) => { const old = p.of === token ? p.rows : [], has = new Set(old.map((x) => x.txHash.toLowerCase())), fresh = r.filter((x) => !has.has(x.txHash.toLowerCase())); return fresh.length ? { of: token, rows: [...old, ...fresh].slice(-KEEP) } : p; });
  }, [token]);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    seen.current = new Set();
    if (!token || !markets?.length) return;
    const first = firstNode(), nodes = (ownNode(first) ? [first] : INK_SPARE.slice(0, 2)).map((u) => askAt(u, 6_000)), asks = askFor(markets, token), pass = ours();
    let dead = false, timer = 0, at = 0, from = 0, broke = 0;
    const lap = async () => {
      if (dead || document.visibilityState === "hidden") return;
      at = Date.now();
      const node = nodes[broke % nodes.length];
      try {
        const head = (await node("eth_getBlockByNumber", ["latest", false])) as Head, block = Number(head.number);
        // (just opened, or away for long: the site's list has what is older)
        if (!from || block - from > FAR) from = Math.max(0, block - BACK);
        const logs = (await Promise.all(asks.map((q) => node("eth_getLogs", [{ ...q, fromBlock: hex(from), toBlock: hex(block) }])))).flat() as (Log & { transactionHash: string; blockNumber: string })[];
        const fresh = [...new Map(logs.filter((l) => !seen.current.has(l.transactionHash)).map((l) => [l.transactionHash, l])).values()].slice(-AT_ONCE);
        const got = await Promise.all(fresh.map(async (l) => {
          const r = (await node("eth_getTransactionReceipt", [l.transactionHash]).catch(() => null)) as Receipt | null;
          if (!r) return null; // (that node is a moment behind itself: asked again on the next lap)
          seen.current.add(l.transactionHash);
          // (a block a second here, should a node leave the time out)
          const time = l.blockTimestamp ? Number(l.blockTimestamp) : Number(head.timestamp) - (block - Number(l.blockNumber));
          return r.status === "0x1" ? rowsIn({ hash: l.transactionHash, from: r.from, time, logs: r.logs }, token, markets, pass) : [];
        }));
        if (dead) return;
        add(got.flatMap((x) => x ?? []));
        broke = 0;
        const missed = fresh.filter((_, i) => !got[i]).map((l) => Number(l.blockNumber));
        from = Math.min(block + 1 - OVERLAP, ...missed);
      } catch { broke++; }
      if (!dead) timer = window.setTimeout(() => void lap(), broke ? Math.min(15_000, LAP_MS * 2 ** broke) : LAP_MS);
    };
    const back = () => { if (document.visibilityState === "visible" && Date.now() - at > LAP_MS) { window.clearTimeout(timer); void lap(); } };
    document.addEventListener("visibilitychange", back);
    void lap();
    return () => { dead = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); };
  }, [token, markets, add]);
  return { rows: rows.of === token ? rows.rows : NONE, add };
}
const NONE: readonly Row[] = [];

/** How a token launched here is traded: over its curve or in its pool. null = not read yet; none = in a coin that ETH does
 *  not reach. `open`: its pool is open (a curve that fills up closes, and the way changes). */
export function useInkWays(token: string | null, open: boolean | undefined): { ways: readonly Route[] | null; again: () => void } {
  const [found, setFound] = useState<{ of: string; ways: readonly Route[] } | null>(null), [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!token) return;
    let dead = false, timer = 0;
    const look = (n: number) => {
      import("@/lib/inkpad/swap/client").then((m) => m.padWays(token as Address, (turn > 0 || open === true) && n === 0))
        .then((ways) => { if (!dead) setFound((p) => (p?.of === token && JSON.stringify(p.ways) === JSON.stringify(ways) ? p : { of: token, ways })); }, () => { if (!dead) timer = window.setTimeout(() => look(n + 1), Math.min(8_000, 700 * 2 ** n)); });
    };
    look(0);
    return () => { dead = true; window.clearTimeout(timer); };
  }, [token, open, turn]);
  return { ways: found && found.of === token ? found.ways : null, again: useCallback(() => setTurn((n) => n + 1), []) };
}
