"use client";
// STARKNET ADVANCED ORDERS, browser side (see lib/starknet/conditions.ts). One SNIP-12 signature per ~30 min
// (kept in this tab's sessionStorage) authorizes list / place / cancel. While anything is armed the page takes
// the watcher's price and its own order changes from the live stream (/api/live/stream, pushed the moment the
// watcher reads them) and runs UniPad's own trigger rule on each print, so a crossing is acted on at once,
// even before the server's flag arrives. If the stream is refused it falls back to polling: orders every 2 s,
// the watcher's price every 0.5 s.
import { useCallback, useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import { signCommunity, type Connected } from "@/lib/client/communityWallets";
import { mergeOrder, useOrderStream } from "@/lib/client/orderStream";
import type { ConditionInput, ConditionOrder } from "@/lib/live/conditionTypes";
import { snCondAuthTypedData, snKey, SN_COND_AUTH_TTL_MS } from "@/lib/starknet/conditions";
import { snFiredLive, snLocalFired, type SnOrder, type SnRole } from "@/lib/starknet/orderOps";

export type { ConditionOrder, SnOrder };
const API = "/api/starknet/conditions";
const authKey = (maker: string) => `sn-cond-auth:${snKey(maker)}`;

function cachedAuth(maker: string): string | null {
  try {
    const raw = sessionStorage.getItem(authKey(maker));
    if (!raw) return null;
    const p = JSON.parse(raw) as { exp: number; header: string };
    return p.exp - Date.now() > 60_000 ? p.header : null;
  } catch {
    return null;
  }
}
/** The wallet's capability header when this tab already holds one (no prompt), as headers: a bundle plan sends it so
 *  the server can give a $STARKPAD holder its rate (app/api/starknet/curve: the rate needs the payer's signature). */
export function snAuthHeaders(maker: string | null | undefined): Record<string, string> {
  const h = maker ? cachedAuth(maker) : null;
  return h ? { "x-sn-cond-auth": h } : {};
}
const signing = new Map<string, Promise<string>>();
/** The capability header, signing once when there is none (concurrent callers share one wallet prompt). */
export async function ensureSnAuth(conn: Connected, maker: string): Promise<string> {
  const have = cachedAuth(maker);
  if (have) return have;
  const k = snKey(maker);
  let p = signing.get(k);
  if (!p) {
    p = (async () => {
      const exp = Date.now() + SN_COND_AUTH_TTL_MS;
      const sig = await signCommunity(conn, "", { typed: snCondAuthTypedData(k, exp), nonce: "" });
      const header = btoa(JSON.stringify({ maker: k, exp, signature: Array.isArray(sig) ? sig.map(String) : [] }));
      try { sessionStorage.setItem(authKey(k), JSON.stringify({ exp, header })); } catch { /* private window: sign again next time */ }
      return header;
    })().finally(() => signing.delete(k));
    signing.set(k, p);
  }
  return p;
}

async function call<T>(header: string, maker: string, init: { method: "GET" | "POST"; query?: string; body?: unknown }): Promise<T> {
  const r = await fetch(withBase(`${API}${init.query ?? ""}`), {
    method: init.method, cache: "no-store",
    headers: { "x-sn-cond-auth": header, ...(init.body ? { "content-type": "application/json" } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const j = await r.json().catch(() => ({}));
  // a refused capability (expired, or signed by another account): sign again next time
  if (r.status === 401) { try { sessionStorage.removeItem(authKey(maker)); } catch { /* */ } }
  if (!r.ok) throw new Error(j?.error || `request failed (${r.status})`);
  return j as T;
}

export type SnPlaceBody = Omit<ConditionInput, "maker" | "chain"> & { sizePct?: number; priceEq?: { limit?: number; tp?: number; sl?: number } };
export async function placeSnOrder(conn: Connected, maker: string, body: SnPlaceBody): Promise<SnOrder> {
  return call(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action: "place", maker, ...body } });
}
/** cancel, or consume after the trade landed (`hash`: the server reads what it traded from the receipt). */
export async function updateSnOrder(conn: Connected, maker: string, id: string, action: "cancel" | "consume", hash?: string): Promise<SnOrder> {
  return call(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action, maker, id, ...(hash ? { hash } : {}) } });
}
/** TP / SL legs together (OCO): `role` tp | sl, each with its own size. One write, all or nothing. */
export async function placeSnGroup(conn: Connected, maker: string, legs: (SnPlaceBody & { role: SnRole })[]): Promise<SnOrder[]> {
  return (await call<{ orders: SnOrder[] }>(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action: "placeGroup", maker, legs } })).orders;
}
/** Every open order (one token's when given), cancelled in one write. */
export async function cancelAllSnOrders(conn: Connected, maker: string, token?: string): Promise<string[]> {
  return (await call<{ cancelled: string[] }>(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action: "cancelAll", maker, ...(token ? { token } : {}) } })).cancelled;
}
/** Edit price / amount: the old order cancelled and the new one placed in one write (keeps its OCO group). */
export async function replaceSnOrder(conn: Connected, maker: string, id: string, body: SnPlaceBody): Promise<SnOrder> {
  return call(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action: "replace", maker, id, ...body } });
}
/** This tab's id for the one-sender claim (orderOps "sending"): per tab, so a second tab of the same browser waits too. */
let tabId = "";
export function snTabId(): string {
  if (tabId) return tabId;
  try { tabId = sessionStorage.getItem("sn-orders-tab") || ""; if (!tabId) { tabId = (globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + Math.random().toString(16).slice(2)).slice(0, 36); sessionStorage.setItem("sn-orders-tab", tabId); } } catch { tabId = String(Date.now()) + Math.random().toString(16).slice(2); }
  return tabId;
}
export type SnSendResult = { ok: boolean; why?: string; order: SnOrder | null };
/** claim before the wallet opens; sent with the hash; release when nothing was sent or it reverted; rearm a missed limit. */
export async function sendSnOrder(conn: Connected, maker: string, id: string, action: "claim" | "sent" | "release" | "rearm", extra: { hash?: string; note?: string } = {}): Promise<SnSendResult> {
  return call(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action, maker, id, by: snTabId(), ...extra } });
}
// One refresh for every view of a wallet's orders on the page (the ticket, the list, the chart lines, the position):
// whichever view reads a new list hands it to the others in the same tick, and a refresh asked by one re-reads for all.
type SnSnap = { open: SnOrder[]; history: SnOrder[]; priceAt: Record<string, number>; skew: number };
const hub = new Map<string, Set<(s: SnSnap | null, from: object) => void>>();
const tell = (maker: string, s: SnSnap | null, from: object) => { for (const fn of hub.get(maker) ?? []) fn(s, from); };
/** The order fired with nothing to trade: closed as Failed with the reason. */
export async function failSnOrder(conn: Connected, maker: string, id: string, reason: string): Promise<SnOrder> {
  return call(await ensureSnAuth(conn, maker), maker, { method: "POST", body: { action: "fail", maker, id, reason } });
}

/** TWAP slices (lib/live/twap.ts): `fill` records a landed slice by its hash (the server reads the receipt before it
 *  counts; a just-landed hash can lag a node, so "hasn't landed" retries for a few seconds), `skip`, `pause`, `resume`. */
export async function twapSnOrder(conn: Connected, maker: string, id: string, action: "fill" | "skip" | "pause" | "resume", extra: { hash?: string; round?: number; reason?: string } = {}): Promise<ConditionOrder> {
  const header = await ensureSnAuth(conn, maker);
  for (let i = 0; ; i++) {
    try { return await call<ConditionOrder>(header, maker, { method: "POST", body: { action, maker, id, ...extra } }); } catch (e) {
      if (action !== "fill" || i >= 6 || !/hasn't landed/.test(String((e as Error)?.message))) throw e;
      await new Promise((r) => setTimeout(r, 1_000 + i * 500));
    }
  }
}
export const isSnTwap = (o: ConditionOrder) => o.kind === "dca" && !!o.dca && Array.isArray(o.dca.fills);

export const snDcaDue = (o: ConditionOrder, now = Date.now()) => o.kind === "dca" && o.status === "armed" && !!o.dca && !o.dca.paused && now >= o.dca.nextAt && o.dca.done < o.dca.rounds;

/**
 * The wallet's orders (after its one signature), plus a local 0.5 s trigger check. `fired` = ids whose
 * trigger crossed (server-flagged, seen locally, or a DCA round due): ready to execute now.
 */
export function useSnOrders(conn: Connected | null, maker: string | undefined) {
  const [open, setOpen] = useState<SnOrder[]>([]);
  const [history, setHistory] = useState<SnOrder[]>([]);
  const [authed, setAuthed] = useState(false);
  const [localFired, setLocalFired] = useState<Record<string, string>>({});
  const [prices, setPrices] = useState<Record<string, { priceUsd: number; mcapUsd: number } | null>>({});
  const [bump, setBump] = useState(0);
  const me = useRef({}).current;
  const mk = maker ? snKey(maker) : "";
  // a refresh asked here re-reads here and tells the wallet's other views to take that same read
  const refresh = useCallback(() => setBump((b) => b + 1), []);
  /** When the watcher last read each token's price (server clock) and this browser's offset from that clock. */
  const [priceAt, setPriceAt] = useState<Record<string, number>>({});
  const skew = useRef(0);
  /** Goes up whenever the set of orders or any order's state changed: the position and balances re-read on it. */
  const [rev, setRev] = useState(0);
  const sig = useRef("");
  const take = useCallback((s: SnSnap) => {
    openRef.current = s.open; historyRef.current = s.history; skew.current = s.skew;
    setOpen(s.open); setHistory(s.history); setPriceAt(s.priceAt);
    const g = [...s.open, ...s.history].map((x) => `${x.id}:${x.status}:${x.sending?.tx ?? (x.sending ? "c" : "")}:${x.txHash ?? ""}`).sort().join("|");
    if (g !== sig.current) { sig.current = g; setRev((r) => r + 1); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!mk) return;
    const fn = (s: SnSnap | null, from: object) => { if (from !== me && s) take(s); };
    const set = hub.get(mk) ?? new Set();
    hub.set(mk, set); set.add(fn);
    return () => { set.delete(fn); if (!set.size) hub.delete(mk); };
  }, [mk, me, take]);
  const openRef = useRef(open);
  openRef.current = open;
  const historyRef = useRef(history);
  historyRef.current = history;
  const pricesRef = useRef(prices);
  pricesRef.current = prices;

  useEffect(() => { setAuthed(!!maker && !!cachedAuth(maker)); setOpen([]); setHistory([]); }, [maker]);
  const signIn = useCallback(async () => {
    if (!conn || !maker) return;
    await ensureSnAuth(conn, maker);
    setAuthed(true);
    refresh();
  }, [conn, maker, refresh]);

  // UniPad's trigger rule on the watcher's prices (each stream print, each fallback poll). A market-cap order waits
  // for a market-cap read: on mcap 0 it was judged on price x the launch supply and fired false stop-losses.
  const check = useCallback((quotes: Record<string, { priceUsd: number; mcapUsd: number } | null>) => {
    const now = Date.now();
    const fired = snLocalFired(openRef.current, (t) => quotes[snKey(t)], now);
    setLocalFired((prev) => (JSON.stringify(prev) === JSON.stringify(fired) ? prev : fired));
  }, []);

  // the live stream: the watcher's price per armed token and this wallet's order changes
  const armedTokens = [...new Set(open.filter((o) => o.status === "armed" && o.kind !== "dca").map((o) => snKey(o.token)))].sort().join(",");
  const stream = useOrderStream("starknet", armedTokens, maker ? snKey(maker) : undefined, maker && authed ? cachedAuth(maker) : null,
    (t, priceUsd, mcapUsd) => {
      if (!(priceUsd > 0)) return;
      const next = { ...pricesRef.current, [t]: { priceUsd, mcapUsd } };
      pricesRef.current = next;
      setPrices(next);
      check(next);
    },
    (o) => {
      const m = mergeOrder(openRef.current, historyRef.current, o);
      const s = { open: m.open, history: m.history, priceAt: priceAtRef.current, skew: skew.current };
      take(s);
      if (mk) tell(mk, s, me);
    });
  const priceAtRef = useRef(priceAt);
  priceAtRef.current = priceAt;
  const streamRef = useRef(stream);
  streamRef.current = stream;

  // the list: every 2 s while something is armed (10 s while the stream carries order changes), 15 s otherwise
  useEffect(() => {
    if (!maker || !authed) return;
    let dead = false, timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const h = cachedAuth(maker);
      if (!h) { setAuthed(false); return; }
      try {
        const r = await call<{ open: SnOrder[]; history: SnOrder[]; priceAt?: Record<string, number>; now?: number }>(h, maker, { method: "GET", query: `?maker=${snKey(maker)}` });
        if (!dead) {
          const s = { open: r.open, history: r.history, priceAt: r.priceAt ?? {}, skew: r.now ? Date.now() - r.now : 0 };
          take(s);
          tell(snKey(maker), s, me);
        }
      } catch { /* keep the last list */ }
      const armed = openRef.current.some((o) => o.status === "armed");
      if (!dead) timer = setTimeout(read, armed ? (streamRef.current.withOrders ? 10_000 : 2_000) : 15_000);
    };
    void read();
    return () => { dead = true; clearTimeout(timer); };
  }, [maker, authed, bump]);

  // fallback: the watcher's own price for every armed token, every 0.5 s, only while the stream is not up
  useEffect(() => {
    if (!armedTokens || stream.ok) return;
    let dead = false;
    const tick = async () => {
      if (document.hidden) return;
      try {
        const r = await fetch(withBase(`${API}?quotes=${armedTokens}`), { cache: "no-store" }).then((x) => x.json()) as { quotes?: Record<string, { priceUsd: number; mcapUsd: number } | null> };
        if (dead || !r.quotes) return;
        pricesRef.current = r.quotes;
        setPrices(r.quotes);
        check(r.quotes);
      } catch { /* next tick */ }
    };
    void tick();
    const id = setInterval(tick, 500);
    return () => { dead = true; clearInterval(id); };
  }, [armedTokens, stream.ok, check]);
  // an order that left "armed" (stream / list) drops out of the local flags
  useEffect(() => { if (!armedTokens) setLocalFired({}); else check(pricesRef.current); }, [armedTokens, open, check]);

  const now = Date.now();
  // a fired order is offered until its deadline (it was offered forever, past the watcher's expiry)
  const ready = open.filter((o) => snFiredLive(o, now) || (!!localFired[o.id] && now < o.expiresAt) || snDcaDue(o, now));
  /** How old the watcher's price for `token` is (ms), or null when it has not read one yet / nothing is armed there. */
  const priceAgeMs = (token: string): number | null => { const at = priceAt[snKey(token)]; return at === undefined ? null : at > 0 ? Math.max(0, now - skew.current - at) : Infinity; };
  return { open, history, ready, localFired, prices, authed, signIn, refresh, streaming: stream.ok, rev, priceAgeMs };
}
