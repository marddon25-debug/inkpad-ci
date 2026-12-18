"use client";
// Paging an Elysium token's tape back in time (owner 2026-11-05: "trade history for bundle must have more transactions
// there"). The first 200 come with the page's snapshot and new ones from the live poll; "Load more" asks ElysPad's
// indexer for the page older than the oldest row shown (/api/trades/<token>?before=), which reads back to the token's
// first trade (more:false at the end).
import { useCallback, useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import { mergeTape, pickElysiumTrades, type ElysiumTapeTrade } from "./tape";

export function useOlderTrades(token: string, enabled: boolean, oldestShown: number | null) {
  const [older, setOlder] = useState<ElysiumTapeTrade[]>([]);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; setOlder([]); setMore(true); setErr(""); }, [token]);
  const loadMore = useCallback(async () => {
    if (!enabled || loading || !more) return;
    // nothing shown yet (a quiet token: no trade in the indexer's memory window): page back from now
    const oldest = Math.min(oldestShown ?? Infinity, ...older.map((t) => t.time));
    const before = Number.isFinite(oldest) ? oldest : Math.floor(Date.now() / 1000) + 1;
    setLoading(true); setErr("");
    const asked = token;
    try {
      const r = await fetch(withBase(`/api/elysium/market/trades/${token}?before=${before}&limit=200`), { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      if (tokenRef.current !== asked) return;
      const got = pickElysiumTrades(j) ?? [];
      setOlder((o) => mergeTape(o, got));
      setMore(!!j.more && got.length > 0);
    } catch (e) {
      if (tokenRef.current === asked) setErr((e as Error).message || "Couldn't load older trades.");
    } finally {
      if (tokenRef.current === asked) setLoading(false);
    }
  }, [enabled, loading, more, oldestShown, older, token]);
  return { older, more, loading, err, loadMore };
}
