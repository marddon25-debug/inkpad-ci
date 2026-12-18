"use client";
// The chart's two live inputs beside the trades: the dev wallets (to mark the dev's own trades) and
// an indexer's per-timeframe candles (GeckoTerminal), both through the shared poll store.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePoll, usePollSeed } from "./poll";
import { withBase } from "../basePath";
import { canonical, devSet, type DevWallets } from "../devWallets";
import { GT_OHLCV_TF, gtOhlcvPath, parseGtOhlcv, type OhlcvTf } from "../terminalChains";
import { GT_API } from "../terminalGt";
import type { ChartCandle } from "../chartTrades";

/** The dev wallets of a launch: GET /api/dev-wallets (the creator plus the wallets it funded in the
 *  launch transaction, served by the token-data layer), else the creator(s) the page already knows. */
export function useDevSet(chain: string | null | undefined, address: string | null | undefined, known: (string | null | undefined)[] = []): ReadonlySet<string> {
  const url = chain && address ? withBase(`/api/dev-wallets?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}`) : null;
  // A launch transaction never changes: one read, refreshed rarely (the route caches it hard).
  const q = usePoll<DevWallets>(url, { every: 600_000 });
  const knownKey = known.map((a) => canonical(a ?? "")).filter((a) => a && a !== "0x0").join(",");
  return useMemo(() => {
    const s = new Set(devSet(q.data && typeof q.data === "object" && "creator" in q.data ? q.data : null));
    for (const a of knownKey ? knownKey.split(",") : []) s.add(a);
    return s;
  }, [q.data, knownKey]);
}

/** GeckoTerminal's candles of one pool (in USD, `token`'s side), per timeframe, fetched lazily as the
 *  chart asks for a timeframe and polled while shown (every 60 s once drawn, 20 s until then). From
 *  the viewer's browser: GeckoTerminal's quota is per IP and the server's is shared. */
export function useGtOhlcv(net: string, pool: string, token: string): { data: Partial<Record<OhlcvTf, ChartCandle[]>>; onTf: (tf: OhlcvTf) => void; key: string } {
  const key = net && pool && token ? `${net}|${pool}|${token}` : "";
  const [tf, setTf] = useState<OhlcvTf>("15m");
  const [cache, setCache] = useState<{ key: string; data: Partial<Record<OhlcvTf, ChartCandle[]>> }>({ key: "", data: {} });
  const have = cache.key === key && !!cache.data[tf]?.length;
  const q = usePoll<unknown>(key ? `${GT_API}${gtOhlcvPath(net, pool, token, tf)}` : null, { every: have ? 60_000 : 20_000 });
  // (stored per timeframe; an answer is filed under the timeframe its URL asked for)
  // (the poll store hands back the previous URL's answer for one render after the URL changes:
  // that answer is the OLD timeframe's and must not be filed under the new one)
  const last = useRef<{ tf: OhlcvTf; data: unknown }>({ tf, data: null });
  useEffect(() => {
    const was = last.current;
    last.current = { tf, data: q.data };
    if (tf !== was.tf && q.data === was.data) return;
    const bars = parseGtOhlcv(q.data);
    if (!key || !bars?.length) return;
    setCache((c) => ({ key, data: { ...(c.key === key ? c.data : {}), [tf]: bars } }));
  }, [q.data, key, tf]);
  const onTf = useCallback((t: OhlcvTf) => { if (t in GT_OHLCV_TF) setTf(t); }, []);
  return { data: cache.key === key ? cache.data : {}, onTf, key };
}

// ── The house candles (/api/token/<a>/candles) ───────────────────────────────────────────────────────────────────
// The token page used to poll the WHOLE trade history every 15 s and build every candle from it (UNIPAD: 9,059 trades,
// 778 KB gz per poll). The server now folds the same tape into candles per timeframe (lib/server/tokenCandles.ts): the
// chart draws those, with the page's recent trades (time >= asOf) merged on top for the live edge and the markers.

export const PAD_TF_SEC: Record<OhlcvTf, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
export interface PadCandleAnswer { candles: ChartCandle[]; more?: boolean; asOf?: number; syncing?: boolean; initial?: string }
const PAD_TFS = Object.keys(PAD_TF_SEC) as OhlcvTf[];

/** One answer filed under the timeframe it was asked for; older pages are prepended (no duplicate times). */
export function filePadCandles(prev: ChartCandle[] | undefined, page: readonly ChartCandle[], older: boolean): ChartCandle[] {
  if (!older || !prev?.length) return [...page];
  const first = prev[0].time;
  return [...page.filter((c) => c.time < first), ...prev];
}

/** Server candles per timeframe in the chart's unit (`k` = chart unit per quote unit, as fromPadTrades), with each
 *  timeframe's `asOf` (only trades at or after it are merged by the chart) and whether older pages exist. */
export function usePadCandles(chain: string, token: string, k: number, enabled: boolean): {
  key: string; initial: OhlcvTf | "tick" | null; data: Partial<Record<OhlcvTf, ChartCandle[]>>;
  asOf: Partial<Record<OhlcvTf, number>>; more: Partial<Record<OhlcvTf, boolean>>; onTf: (tf: OhlcvTf) => void; onOlder: (tf: OhlcvTf) => void;
} {
  const key = enabled && chain && token ? `${chain}|${token.toLowerCase()}` : "";
  const base = (t: OhlcvTf) => withBase(`/api/token/${encodeURIComponent(token)}/candles?chain=${encodeURIComponent(chain)}&tf=${PAD_TF_SEC[t]}&limit=1500`);
  // The page's server seed (TokenPageClient's layout): always the 1h page, whose `initial` names the timeframe the
  // history fits; when that timeframe's page is seeded too, the chart OPENS on it (no 1h -> initial jump after paint).
  const seed1h = usePollSeed<PadCandleAnswer>(key ? base("1h") : null);
  const seedTf = seed1h && PAD_TFS.includes(seed1h.initial as OhlcvTf) ? (seed1h.initial as OhlcvTf) : null;
  const seededInitial = usePollSeed<PadCandleAnswer>(key && seedTf ? base(seedTf) : null);
  const startTf: OhlcvTf = seedTf && (seedTf === "1h" || seededInitial) ? seedTf : "1h";
  const [tf, setTf] = useState<OhlcvTf>(startTf);
  const [st, setSt] = useState<{ key: string; initial: OhlcvTf | "tick" | null; data: Partial<Record<OhlcvTf, ChartCandle[]>>; asOf: Partial<Record<OhlcvTf, number>>; more: Partial<Record<OhlcvTf, boolean>> }>(() => {
    // seeded: the first render already holds the opening timeframe's candles (server and client render alike)
    const first = startTf === "1h" ? seed1h : seededInitial;
    if (!key || !seed1h || !first || !Array.isArray(first.candles)) return { key: "", initial: null, data: {}, asOf: {}, more: {} };
    const init = PAD_TFS.includes(seed1h.initial as OhlcvTf) || seed1h.initial === "tick" ? (seed1h.initial as OhlcvTf | "tick") : null;
    const data: Partial<Record<OhlcvTf, ChartCandle[]>> = { [startTf]: [...first.candles] };
    const asOf: Partial<Record<OhlcvTf, number>> = { [startTf]: first.asOf ?? 0 };
    const more: Partial<Record<OhlcvTf, boolean>> = { [startTf]: !!first.more };
    if (startTf !== "1h" && Array.isArray(seed1h.candles)) { data["1h"] = [...seed1h.candles]; asOf["1h"] = seed1h.asOf ?? 0; more["1h"] = !!seed1h.more; }
    return { key, initial: init, data, asOf, more };
  });
  const q = usePoll<PadCandleAnswer>(key ? base(tf) : null, { every: 15_000 });
  const last = useRef<{ tf: OhlcvTf; data: unknown }>({ tf, data: null });
  useEffect(() => {
    const was = last.current;
    last.current = { tf, data: q.data };
    if (tf !== was.tf && q.data === was.data) return; // the previous timeframe's answer, one render late
    const a = q.data;
    if (!key || !a || !Array.isArray(a.candles)) return;
    setSt((s) => {
      const cur = s.key === key ? s : { key, initial: null, data: {}, asOf: {}, more: {} };
      const init = PAD_TFS.includes(a.initial as OhlcvTf) || a.initial === "tick" ? (a.initial as OhlcvTf | "tick") : cur.initial;
      // a poll refreshes the newest page: keep any older pages already prepended in front of it
      const prev = cur.data[tf];
      const page = a.candles;
      const merged = prev?.length && page.length && prev[0].time < page[0].time ? [...prev.filter((c) => c.time < page[0].time), ...page] : [...page];
      return { key, initial: init, data: { ...cur.data, [tf]: merged }, asOf: { ...cur.asOf, [tf]: a.asOf ?? 0 }, more: { ...cur.more, [tf]: cur.more[tf] ?? !!a.more } };
    });
  }, [q.data, key, tf]);
  // the server's own pick, once: open on the timeframe the history fits (its rule is the chart's auto rule)
  // (already opened on the seeded initial: nothing to switch)
  const picked = useRef(startTf !== "1h" || seedTf === "1h" ? key : "");
  useEffect(() => {
    if (st.key !== key || !st.initial || st.initial === "tick" || picked.current === key) return;
    picked.current = key;
    if (st.initial !== tf) setTf(st.initial);
  }, [st.key, st.initial, key, tf]);
  const busy = useRef(new Set<string>());
  const onOlder = useCallback((t: OhlcvTf) => {
    const have = st.key === key ? st.data[t] : undefined;
    if (!key || !have?.length || busy.current.has(`${key}|${t}`)) return;
    busy.current.add(`${key}|${t}`);
    fetch(`${base(t)}&before=${have[0].time}`).then((r) => (r.ok ? r.json() : null)).then((a: PadCandleAnswer | null) => {
      if (!a || !Array.isArray(a.candles)) return;
      setSt((s) => (s.key !== key ? s : { ...s, data: { ...s.data, [t]: filePadCandles(s.data[t], a.candles, true) }, more: { ...s.more, [t]: !!a.more && a.candles.length > 0 } }));
    }).catch(() => {}).finally(() => busy.current.delete(`${key}|${t}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st, key]);
  const onTf = useCallback((t: OhlcvTf) => { if (t in PAD_TF_SEC) setTf(t); }, []);
  // raw quote units -> the chart's unit (price and volume both, as fromPadTrades)
  const data = useMemo(() => {
    if (st.key !== key) return {};
    const out: Partial<Record<OhlcvTf, ChartCandle[]>> = {};
    for (const t of PAD_TFS) { const b = st.data[t]; if (b) out[t] = b.map((c) => ({ time: c.time, open: c.open * k, high: c.high * k, low: c.low * k, close: c.close * k, volume: (c.volume || 0) * k })); }
    return out;
  }, [st, key, k]);
  return { key, initial: st.key === key ? st.initial : null, data, asOf: st.key === key ? st.asOf : {}, more: st.key === key ? st.more : {}, onTf, onOlder };
}
