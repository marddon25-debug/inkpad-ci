"use client";
// The remote markets the automatic setup registered for a token (GET /api/multichain/markets?home=&token=), merged
// with the hand-listed ORACLE_POOLS wherever a page lists a token's markets. Cached per token for the page's life,
// refreshed every minute (a market goes live a few minutes after its launch).
import { useEffect, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { withBase } from "@/lib/basePath";
import { ORACLE_POOLS, type OraclePoolEntry } from "@/lib/multichain/oraclePools";

const cache = new Map<string, { at: number; v: OraclePoolEntry[] }>();
const key = (home: number, token: string) => `${home}:${token.toLowerCase()}`;

async function fetchMarkets(home: number, token: string): Promise<OraclePoolEntry[]> {
  const k = key(home, token);
  const c = cache.get(k);
  if (c && Date.now() - c.at < 60_000) return c.v;
  const r = await fetch(withBase(`/api/multichain/markets?home=${home}&token=${token}`), { cache: "no-store" }).then((x) => x.json()).catch(() => null);
  const v = Array.isArray(r?.markets) ? (r.markets as OraclePoolEntry[]) : c?.v ?? [];
  cache.set(k, { at: Date.now(), v });
  return v;
}

/** ORACLE_POOLS plus this token's registered markets (the list `oraclePoolsFor` takes). */
export function useMarketList(home: number, token: string): readonly OraclePoolEntry[] {
  const [list, setList] = useState<readonly OraclePoolEntry[]>(() => [...ORACLE_POOLS, ...(cache.get(key(home, token))?.v ?? [])]);
  useEffect(() => {
    let stop = false;
    const load = () => void fetchMarkets(home, token).then((v) => { if (!stop) setList([...ORACLE_POOLS, ...v]); });
    load();
    const off = visiblePoll(load, 60_000);
    return () => { stop = true; off(); };
  }, [home, token]);
  return list;
}
