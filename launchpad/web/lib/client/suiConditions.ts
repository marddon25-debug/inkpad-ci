"use client";
// SUI ADVANCED ORDERS, browser side (see lib/sui/conditions.ts). One personal-message signature per ~30 min
// (kept in this tab's sessionStorage) authorizes list / place / cancel. While anything is armed the page takes
// the watcher's price and its own order changes from the live stream (/api/live/stream, pushed the moment the
// watcher reads them) and runs UniPad's trigger rule on each print and every 0.5 s on the page's own live
// price. If the stream is refused it falls back to polling: orders every 2 s, the watcher's price every 0.5 s.
import { useCallback, useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import { evaluateCondition, type ConditionInput, type ConditionOrder } from "@/lib/live/conditionTypes";
import { mergeOrder, useOrderStream } from "@/lib/client/orderStream";
import { encodeSuiAuth, suiCondAuthMessage, suiKey, suiOrderQuote, SUI_COND_AUTH_TTL_MS, type SuiOrderChain } from "@/lib/sui/conditions";

export type { ConditionOrder };
/** Signs a UTF-8 personal message with the connected Sui account; resolves to the serialized signature. */
export type SuiMessageSigner = (message: string) => Promise<string>;
export type SuiQuote = { priceUsd: number; mcapUsd: number; nativeUsd: number };
const API = "/api/sui/conditions";
const authKey = (chain: string, maker: string) => `sui-cond-auth:${chain}:${suiKey(maker)}`;

function cachedAuth(chain: string, maker: string): string | null {
  try {
    const raw = sessionStorage.getItem(authKey(chain, maker));
    if (!raw) return null;
    const p = JSON.parse(raw) as { exp: number; header: string };
    return p.exp - Date.now() > 60_000 ? p.header : null;
  } catch {
    return null;
  }
}
const signing = new Map<string, Promise<string>>();
/** The capability header, signing once when there is none (concurrent callers share one wallet prompt). */
export async function ensureSuiAuth(sign: SuiMessageSigner, chain: SuiOrderChain, maker: string): Promise<string> {
  const have = cachedAuth(chain, maker);
  if (have) return have;
  const k = `${chain}|${suiKey(maker)}`;
  let p = signing.get(k);
  if (!p) {
    p = (async () => {
      const exp = Date.now() + SUI_COND_AUTH_TTL_MS;
      const m = suiKey(maker);
      const signature = await sign(suiCondAuthMessage(m, chain, exp));
      const header = encodeSuiAuth({ maker: m, chain, exp, signature });
      try { sessionStorage.setItem(authKey(chain, m), JSON.stringify({ exp, header })); } catch { /* private window: sign again next time */ }
      return header;
    })().finally(() => signing.delete(k));
    signing.set(k, p);
  }
  return p;
}

async function call<T>(header: string, chain: string, maker: string, init: { method: "GET" | "POST"; query?: string; body?: unknown }): Promise<T> {
  const r = await fetch(withBase(`${API}${init.query ?? ""}`), {
    method: init.method, cache: "no-store",
    headers: { "x-sui-cond-auth": header, ...(init.body ? { "content-type": "application/json" } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const j = await r.json().catch(() => ({}));
  // a refused capability (expired, or signed by another account): sign again next time
  if (r.status === 401) { try { sessionStorage.removeItem(authKey(chain, maker)); } catch { /* */ } }
  if (!r.ok) throw new Error(j?.error || `request failed (${r.status})`);
  return j as T;
}

export type SuiPlaceBody = Omit<ConditionInput, "maker" | "chain">;
export async function placeSuiOrder(sign: SuiMessageSigner, chain: SuiOrderChain, maker: string, body: SuiPlaceBody): Promise<ConditionOrder> {
  return call(await ensureSuiAuth(sign, chain, maker), chain, maker, { method: "POST", body: { action: "place", chain, maker, ...body } });
}
export async function updateSuiOrder(sign: SuiMessageSigner, chain: SuiOrderChain, maker: string, id: string, action: "cancel" | "consume"): Promise<ConditionOrder> {
  return call(await ensureSuiAuth(sign, chain, maker), chain, maker, { method: "POST", body: { action, chain, maker, id } });
}

/** TWAP slices (lib/live/twap.ts): `fill` records a landed slice by its digest (the server reads the tx before it counts;
 *  a just-landed digest can lag the indexer, so this retries "hasn't landed" for a few seconds), `skip`, `pause`, `resume`. */
export async function twapSuiOrder(sign: SuiMessageSigner, chain: SuiOrderChain, maker: string, id: string, action: "fill" | "skip" | "pause" | "resume", extra: { hash?: string; round?: number; reason?: string } = {}): Promise<ConditionOrder> {
  const header = await ensureSuiAuth(sign, chain, maker);
  for (let i = 0; ; i++) {
    try { return await call<ConditionOrder>(header, chain, maker, { method: "POST", body: { action, chain, maker, id, ...extra } }); } catch (e) {
      if (action !== "fill" || i >= 6 || !/hasn't landed/.test(String((e as Error)?.message))) throw e;
      await new Promise((r) => setTimeout(r, 1_000 + i * 500));
    }
  }
}
export const isSuiTwap = (o: ConditionOrder) => o.kind === "dca" && !!o.dca && Array.isArray(o.dca.fills);

export const suiDcaDue = (o: ConditionOrder, now = Date.now()) => o.kind === "dca" && o.status === "armed" && !!o.dca && !o.dca.paused && now >= o.dca.nextAt && o.dca.done < o.dca.rounds;

/**
 * The wallet's orders on one Sui network (after its one signature), plus a local 0.5 s trigger check against
 * BOTH the watcher's price and the page's own live price (`pagePriceBase`, SUI per token, for `market`).
 * `ready` = orders to execute now (server-flagged, seen locally, or a DCA round due).
 */
export function useSuiOrders(sign: SuiMessageSigner | null, chain: SuiOrderChain, maker: string | undefined, market: string, pagePriceBase?: number) {
  const [open, setOpen] = useState<ConditionOrder[]>([]);
  const [history, setHistory] = useState<ConditionOrder[]>([]);
  const [authed, setAuthed] = useState(false);
  const [localFired, setLocalFired] = useState<Record<string, string>>({});
  const [prices, setPrices] = useState<Record<string, SuiQuote | null>>({});
  const [bump, setBump] = useState(0);
  const refresh = useCallback(() => setBump((b) => b + 1), []);
  const openRef = useRef(open);
  openRef.current = open;
  const historyRef = useRef(history);
  historyRef.current = history;
  const pageRef = useRef<{ market: string; priceBase?: number }>({ market, priceBase: pagePriceBase });
  pageRef.current = { market: suiKey(market), priceBase: pagePriceBase };
  const pricesRef = useRef(prices);
  pricesRef.current = prices;

  useEffect(() => { setAuthed(!!maker && !!cachedAuth(chain, maker)); setOpen([]); setHistory([]); }, [maker, chain]);
  const signIn = useCallback(async () => {
    if (!sign || !maker) return;
    await ensureSuiAuth(sign, chain, maker);
    setAuthed(true);
    refresh();
  }, [sign, chain, maker, refresh]);

  // the live stream: the watcher's price per armed market and this wallet's order changes
  const armedTokens = [...new Set(open.filter((o) => o.status === "armed" && o.kind !== "dca").map((o) => suiKey(o.token)))].sort().join(",");
  const runRef = useRef<() => void>(() => {});
  const stream = useOrderStream(chain, armedTokens, maker ? suiKey(maker) : undefined, maker && authed ? cachedAuth(chain, maker) : null,
    (t, priceUsd, mcapUsd) => {
      if (!(priceUsd > 0)) return;
      const next = { ...pricesRef.current, [t]: { priceUsd, mcapUsd, nativeUsd: pricesRef.current[t]?.nativeUsd ?? 0 } };
      pricesRef.current = next;
      setPrices(next);
      runRef.current(); // the trigger rule on this print, at once
    },
    (o) => {
      if (o.chain !== chain) return;
      const m = mergeOrder(openRef.current, historyRef.current, o);
      openRef.current = m.open;
      historyRef.current = m.history;
      setOpen(m.open);
      setHistory(m.history);
    });
  const streamRef = useRef(stream);
  streamRef.current = stream;

  // the list: every 2 s while something is armed (10 s while the stream carries order changes), 15 s otherwise
  useEffect(() => {
    if (!maker || !authed) return;
    let dead = false, timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const h = cachedAuth(chain, maker);
      if (!h) { setAuthed(false); return; }
      try {
        const r = await call<{ open: ConditionOrder[]; history: ConditionOrder[] }>(h, chain, maker, { method: "GET", query: `?chain=${chain}&maker=${suiKey(maker)}` });
        if (!dead) { setOpen(r.open); setHistory(r.history); }
      } catch { /* keep the last list */ }
      const armed = openRef.current.some((o) => o.status === "armed");
      if (!dead) timer = setTimeout(read, armed ? (streamRef.current.withOrders ? 10_000 : 2_000) : 15_000);
    };
    void read();
    return () => { dead = true; clearTimeout(timer); };
  }, [maker, authed, bump, chain]);

  // the watcher's own price for every armed market: every 0.5 s without the stream; every 10 s with it
  // (that read also carries SUI/USD, which the page's own price needs on mainnet)
  useEffect(() => {
    if (!armedTokens) return;
    let dead = false;
    const tick = async () => {
      if (document.hidden) return;
      try {
        const r = await fetch(withBase(`${API}?chain=${chain}&quotes=${armedTokens}`), { cache: "no-store" }).then((x) => x.json()) as { quotes?: Record<string, SuiQuote | null> };
        if (!dead && r.quotes) { pricesRef.current = r.quotes; setPrices(r.quotes); }
      } catch { /* next tick */ }
    };
    void tick();
    const id = setInterval(tick, stream.ok ? 10_000 : 500);
    return () => { dead = true; clearInterval(id); };
  }, [armedTokens, chain, stream.ok]);

  // the local trigger rule, every 0.5 s: the watcher's figure, and the page's own live price for this market
  useEffect(() => {
    if (!armedTokens) { setLocalFired({}); return; }
    const run = () => {
      const now = Date.now();
      const fired: Record<string, string> = {};
      for (const o of openRef.current) {
        if (o.status !== "armed" || o.kind === "dca") continue;
        const k = suiKey(o.token);
        const srv = pricesRef.current[k];
        const cands: { priceUsd: number; mcapUsd: number }[] = [];
        if (srv && srv.priceUsd > 0) cands.push(srv);
        const pg = pageRef.current;
        if (pg.market === k && pg.priceBase && pg.priceBase > 0) {
          const q = suiOrderQuote(pg.priceBase, chain, srv?.nativeUsd ?? 0);
          if (q) cands.push(q);
        }
        for (const q of cands) {
          const e = evaluateCondition(o, q.priceUsd, now, q.mcapUsd);
          if (e.fire) { fired[o.id] = e.reason ?? "Trigger crossed."; break; }
        }
      }
      setLocalFired((prev) => (JSON.stringify(prev) === JSON.stringify(fired) ? prev : fired));
    };
    runRef.current = run;
    run();
    const id = setInterval(run, 500);
    return () => { clearInterval(id); runRef.current = () => {}; };
  }, [armedTokens, chain]);

  const now = Date.now();
  const ready = open.filter((o) => o.status === "triggered" || !!localFired[o.id] || suiDcaDue(o, now));
  return { open, history, ready, localFired, prices, authed, signIn, refresh, streaming: stream.ok };
}
