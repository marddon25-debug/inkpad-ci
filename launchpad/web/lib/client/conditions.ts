"use client";
// Browser side of LIVE server-watched conditional orders (/api/live/conditions): place, list, cancel
// and consume stop / TP-SL / trailing / DCA orders. Non-custodial: the server only arms and flags; a
// watcher marks an order 'triggered' when its price crosses, and here the browser surfaces a one-tap
// "Execute now" that opens the market ticket prefilled with a fresh quote the user signs. After the
// user signs, the host calls consumeCondition() to close the order (or advance a DCA round). Nothing
// executes on its own.
import { useCallback, useEffect, useState } from "react";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { conditionAuthMessage, CONDITION_AUTH_TTL_MS, evaluateCondition, type ConditionInput, type ConditionOrder } from "@/lib/live/conditionTypes";
import { cachedSession, SESSION_EVENT } from "@/lib/client/account";
import { SESSION_HEADER } from "@/lib/account/core";

export type { ConditionOrder, ConditionKind } from "@/lib/live/conditionTypes";

export class ConditionError extends Error {}
export const conditionErrorText = (e: unknown): string => {
  const m = String((e as any)?.message || e || "Something went wrong.");
  if (/user rejected|denied|rejected the request/i.test(m)) return "You declined the signature in your wallet.";
  return m.slice(0, 200);
};

// ---- wallet-ownership capability (one signature per ~30-min session, reused on every call) ----
const authCache = new Map<string, { exp: number; header: string }>();
const authEventName = "unipad:condauth";
function readStoredAuth(maker: string): { exp: number; header: string } | null {
  const lower = maker.toLowerCase();
  const hit = authCache.get(lower);
  if (hit) return hit;
  try {
    // localStorage, not sessionStorage: an alert / push opens a NEW tab, which had no capability,
    // listed nothing, and so never opened the prefilled trade.
    const raw = localStorage.getItem("unipad.condauth." + lower) ?? sessionStorage.getItem("unipad.condauth." + lower);
    if (raw) {
      const p = JSON.parse(raw) as { exp: number; header: string };
      if (p && p.exp > Date.now()) { authCache.set(lower, p); return p; }
    }
  } catch { /* private mode */ }
  return null;
}
function orderCapability(maker: string): string | null {
  const p = readStoredAuth(maker);
  return p && p.exp - Date.now() > 60_000 ? p.header : null;
}
/** Headers that authorize `maker`'s order calls: a UniPad sign-in session when this browser has
 *  one (no extra popup), else the short-lived order capability. null = neither (never prompts). */
function authHeaders(maker: string): Record<string, string> | null {
  const s = cachedSession(maker);
  if (s) return { [SESSION_HEADER]: s };
  const c = orderCapability(maker);
  return c ? { "x-cond-auth": c } : null;
}
/** Truthy when this browser can already act on `maker`'s orders (never prompts). */
export function cachedConditionAuth(maker?: string): string | null {
  if (!maker) return null;
  return cachedSession(maker) ? "session" : orderCapability(maker);
}
/** Ensure the browser can act on `maker`'s orders, prompting ONE wallet signature when it can't. */
export async function ensureConditionAuth(maker: string, sign?: (message: string) => Promise<string>): Promise<string> {
  const cached = cachedConditionAuth(maker);
  if (cached) return cached;
  const lower = maker.toLowerCase();
  const exp = Date.now() + CONDITION_AUTH_TTL_MS;
  // `sign`: an in-tab key (Instant mode's trading wallet) signs its own capability, with no wallet popup.
  const message = conditionAuthMessage(lower, exp);
  const signature = sign ? await sign(message) : await signMessage(wagmiConfig, { account: maker as `0x${string}`, message });
  const header = btoa(JSON.stringify({ maker: lower, exp, signature }));
  const entry = { exp, header };
  authCache.set(lower, entry);
  try { localStorage.setItem("unipad.condauth." + lower, JSON.stringify(entry)); } catch { /* ignore */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(authEventName));
  return header;
}

async function post<T>(body: Record<string, unknown>, maker: string): Promise<T> {
  await ensureConditionAuth(maker);
  const r = await fetch(withBase("/api/live/conditions"), { method: "POST", headers: { "content-type": "application/json", ...authHeaders(maker) }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new ConditionError(d?.error || `Request failed (${r.status}).`);
  return d as T;
}

export interface PlaceConditionBody extends Omit<ConditionInput, "maker" | "chain"> {
  maker: string;
  chain: string;
}
export function placeCondition(body: PlaceConditionBody & { action?: never }): Promise<ConditionOrder> {
  return post<ConditionOrder>({ action: "place", ...body }, body.maker);
}
export function cancelCondition(maker: string, chain: string, id: string): Promise<ConditionOrder> {
  return post<ConditionOrder>({ action: "cancel", maker, chain, id }, maker);
}
export function consumeCondition(maker: string, chain: string, id: string): Promise<ConditionOrder> {
  return post<ConditionOrder>({ action: "consume", maker, chain, id }, maker);
}

/** TWAP slices: a landed slice by its hash (the server reads the receipt before counting it), a skipped one, pause. */
export function fillSlice(maker: string, chain: string, id: string, hash: string): Promise<ConditionOrder> {
  return post<ConditionOrder>({ action: "fill", maker, chain, id, hash }, maker);
}
export function skipSlice(maker: string, chain: string, id: string, round: number, reason: string): Promise<ConditionOrder> {
  return post<ConditionOrder>({ action: "skip", maker, chain, id, round, reason }, maker);
}
export function pauseTwap(maker: string, chain: string, id: string, paused: boolean): Promise<ConditionOrder> {
  return post<ConditionOrder>({ action: paused ? "pause" : "resume", maker, chain, id }, maker);
}

/** The trade ticket filled an order it was asked to execute: a TWAP slice is recorded BY ITS HASH (the server reads the
 *  receipt before counting it, so nothing shows as filled before it landed); any other order closes as before. A TWAP
 *  slice with no hash stays due rather than being counted on the page's word. */
export async function closeExecuted(maker: string, chain: string, id: string, hash?: string): Promise<void> {
  const o = feeds.get(maker.toLowerCase())?.data?.open.find((x) => x.id === id) ?? feeds.get(maker)?.data?.open.find((x) => x.id === id);
  const twap = !!o?.dca && Array.isArray(o.dca.fills);
  if (twap) {
    if (!hash) return;
    // A slice that just landed can lag the server's RPC by a block: retry the receipt read briefly.
    for (let i = 0; i < 6; i++) {
      try { await fillSlice(maker, chain, id, hash); break; } catch (e) {
        if (!/hasn't landed/.test(String((e as Error)?.message))) break;
        await new Promise((r) => setTimeout(r, 1_000 + i * 500));
      }
    }
  } else await consumeCondition(maker, chain, id).catch(() => {});
  refreshConditions();
}

export async function listConditions(maker: string, signal?: AbortSignal): Promise<{ open: ConditionOrder[]; history: ConditionOrder[] }> {
  const auth = authHeaders(maker);
  if (!auth) return { open: [], history: [] }; // no session capability yet → nothing to show (no popup)
  const r = await fetch(withBase(`/api/live/conditions?maker=${encodeURIComponent(maker)}`), { signal, cache: "no-store", headers: auth });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new ConditionError(d?.error || `Request failed (${r.status}).`);
  return { open: d.open || [], history: d.history || [] };
}
export const refreshConditions = () => {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("unipad:live-conditions"));
};

type CondData = { open: ConditionOrder[]; history: ConditionOrder[] };
/** Poll cadence while this wallet has an armed / triggered order: a trigger reaches the page in ~2 s. */
export const FAST_POLL_MS = 2_000;
// ONE poller per wallet per tab, shared by every subscriber (trade panel, ticket, chart lines, the
// site-wide alert). Each used to poll on its own every 15 s: 4x the requests and up to 15 s late.
interface Feed { subs: Set<(d: CondData | null, err: string) => void>; intervals: Map<symbol, number>; data: CondData | null; err: string; timer?: ReturnType<typeof setTimeout>; priceTimer?: ReturnType<typeof setTimeout>; ctrl?: AbortController; running: boolean }

// SUB-SECOND TRIGGERS ON THE PAGE. The server watcher re-prices every ~250 ms, but the page only learns of a
// fire on its next status poll. So while a wallet has armed price orders this tab also fetches the watcher's
// own price for their tokens every LOCAL_PRICE_MS and runs the same trigger rule (evaluateCondition): the
// moment the price crosses, the order shows as triggered with its "Execute now". The server stays the source
// of truth (it alerts by push when no page is open); a local fire is held while the server catches up.
export const LOCAL_PRICE_MS = 500;
const LOCAL_HOLD_MS = 15_000;
const localFired = new Map<string, { at: number; reason?: string }>();
function applyLocal(f: Feed) {
  if (!f.data) return;
  const now = Date.now();
  for (const [id, v] of localFired) if (now - v.at > LOCAL_HOLD_MS) localFired.delete(id);
  if (!localFired.size) return;
  f.data = {
    ...f.data,
    open: f.data.open.map((o) => {
      const l = o.status === "armed" ? localFired.get(o.id) : undefined;
      return l ? { ...o, status: "triggered", triggeredAt: l.at, reason: l.reason ?? o.reason } : o;
    }),
  };
}
const localRunning = new Set<string>();
async function localTick(maker: string) {
  if (localRunning.has(maker)) return;
  localRunning.add(maker);
  try { await localRound(maker); } finally { localRunning.delete(maker); }
}
async function localRound(maker: string) {
  const f = feeds.get(maker);
  if (!f) return;
  clearTimeout(f.priceTimer);
  f.priceTimer = undefined;
  const armed = (f.data?.open || []).filter((o) => o.status === "armed" && o.kind !== "dca" && !localFired.has(o.id));
  syncStreams(maker, armed);
  if (!armed.length) return; // runFeed restarts this when armed orders appear
  // The live stream pushes every price move: no poll while it covers every armed chain (re-checked every 2 s).
  const streamed = armed.every((o) => streams.get(`${maker}|${o.chain}`)?.ok);
  if (streamed) {
    const g = feeds.get(maker);
    if (g && !g.priceTimer) g.priceTimer = setTimeout(() => { if (g.priceTimer) g.priceTimer = undefined; void localTick(maker); }, 2_000);
    return;
  }
  if (typeof document === "undefined" || !document.hidden) {
    const byChain = new Map<string, Set<string>>();
    for (const o of armed) (byChain.get(o.chain) ?? byChain.set(o.chain, new Set()).get(o.chain)!).add(o.token.toLowerCase());
    const prices = new Map<string, { priceUsd: number; mcapUsd: number }>();
    await Promise.all([...byChain].map(async ([chain, toks]) => {
      try {
        const r = await fetch(withBase(`/api/live/conditions?quotes=${[...toks].join(",")}&chain=${encodeURIComponent(chain)}`), { cache: "no-store" });
        const d = r.ok ? await r.json() : null;
        for (const [t, q] of Object.entries((d?.quotes ?? {}) as Record<string, { priceUsd: number; mcapUsd: number } | null>)) if (q && q.priceUsd > 0) prices.set(`${chain}|${t}`, q);
      } catch { /* next round */ }
    }));
    const now = Date.now();
    let fired = false;
    for (const o of armed) {
      const q = prices.get(`${o.chain}|${o.token.toLowerCase()}`);
      if (!q) continue;
      const e = evaluateCondition(o, q.priceUsd, now, q.mcapUsd > 0 ? q.mcapUsd : undefined);
      if (e.fire) { localFired.set(o.id, { at: now, reason: e.reason }); fired = true; }
    }
    const g = feeds.get(maker);
    if (!g) return;
    if (fired) {
      applyLocal(g);
      for (const s of g.subs) s(g.data, g.err);
      setTimeout(() => void runFeed(maker), 300); // confirm with the server's own record
    }
  }
  const g = feeds.get(maker);
  if (g && !g.priceTimer) g.priceTimer = setTimeout(() => { if (g.priceTimer) g.priceTimer = undefined; void localTick(maker); }, LOCAL_PRICE_MS);
}
const feeds = new Map<string, Feed>();
function feedDelay(f: Feed, maker: string): number {
  const slow = Math.min(...f.intervals.values(), 15_000);
  const live = (f.data?.open || []).some((o) => o.status === "armed" || o.status === "triggered");
  // While the stream carries this wallet's order changes, the list poll is only a backstop.
  const streamed = [...streams.values()].some((s) => s.maker === maker && s.ok && s.withOrders);
  return live && !streamed ? Math.min(slow, FAST_POLL_MS) : slow;
}

// ---- the live stream (/api/live/stream): one EventSource per (wallet, chain) with armed orders ----
// Prices are pushed the moment the watcher sees them (Arc launcher pools: straight from the swap feed),
// and this wallet's order changes (triggered / expired / done) arrive as they happen. A stream that
// fails (old server, 401, 429, 503) falls back to the polls above and is retried after STREAM_RETRY_MS.
interface Live { es: EventSource; maker: string; chain: string; tokens: string; ok: boolean; withOrders: boolean }
const streams = new Map<string, Live>();
const streamFailedAt = new Map<string, number>();
const STREAM_RETRY_MS = 30_000;
function onStreamPrice(maker: string, chain: string, token: string, priceUsd: number, mcapUsd: number) {
  const f = feeds.get(maker);
  if (!f?.data || !(priceUsd > 0)) return;
  const now = Date.now();
  let fired = false;
  for (const o of f.data.open) {
    if (o.status !== "armed" || o.kind === "dca" || o.chain !== chain || o.token.toLowerCase() !== token || localFired.has(o.id)) continue;
    const e = evaluateCondition(o, priceUsd, now, mcapUsd > 0 ? mcapUsd : undefined);
    if (e.fire) { localFired.set(o.id, { at: now, reason: e.reason }); fired = true; }
  }
  if (!fired) return;
  applyLocal(f);
  for (const s of f.subs) s(f.data, f.err);
  setTimeout(() => void runFeed(maker), 300); // confirm with the server's own record
}
function onStreamOrder(maker: string, o: ConditionOrder) {
  const f = feeds.get(maker);
  if (!f?.data) return;
  const active = o.status === "armed" || o.status === "triggered";
  const rest = { open: f.data.open.filter((x) => x.id !== o.id), history: f.data.history.filter((x) => x.id !== o.id) };
  f.data = active ? { ...rest, open: [o, ...rest.open] } : { open: rest.open, history: [o, ...rest.history] };
  applyLocal(f);
  for (const s of f.subs) s(f.data, f.err);
}
function syncStreams(maker: string, armed: ConditionOrder[]) {
  if (typeof window === "undefined" || typeof EventSource === "undefined") return;
  const want = new Map<string, Set<string>>();
  for (const o of armed) (want.get(o.chain) ?? want.set(o.chain, new Set()).get(o.chain)!).add(o.token.toLowerCase());
  for (const [k, s] of streams) if (s.maker === maker && !want.has(s.chain)) { s.es.close(); streams.delete(k); }
  for (const [chain, toks] of want) {
    const k = `${maker}|${chain}`;
    const tokens = [...toks].sort().slice(0, 20).join(",");
    const cur = streams.get(k);
    if (cur && cur.tokens === tokens) continue;
    if (!cur && Date.now() - (streamFailedAt.get(k) || 0) < STREAM_RETRY_MS) continue;
    if (opening.has(k)) continue;
    opening.add(k);
    void streamAuth(maker).then((auth) => {
      if (!opening.delete(k)) return; // the feed closed while the ticket was minted
      const now = streams.get(k);
      if (now && now.tokens === tokens) return;
      now?.es.close();
      openStream(k, maker, chain, tokens, auth);
    });
  }
}
const opening = new Set<string>();
/** The query that authorizes `maker`'s order events. EVM: a read-only stream ticket minted with the credential in a
 *  HEADER, so no credential lands in a URL (audit 2026-11-02 BSO-2). Sui / Starknet makers: their short-lived order
 *  capability. null = prices only (no credential, or the ticket could not be minted: the order list still polls). */
async function streamAuth(maker: string): Promise<Record<string, string> | null> {
  if (/^0x[0-9a-fA-F]{40}$/.test(maker)) {
    const h = authHeaders(maker);
    if (!h) return null;
    try {
      const r = await fetch(withBase("/api/live/stream/ticket"), { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ maker }) });
      const j = r.ok ? ((await r.json()) as { ticket?: string }) : null;
      return j?.ticket ? { ticket: j.ticket } : null;
    } catch {
      return null;
    }
  }
  const cap = orderCapability(maker);
  return cap ? { auth: cap } : null;
}
function openStream(k: string, maker: string, chain: string, tokens: string, auth: Record<string, string> | null) {
  const qs = new URLSearchParams({ chain, tokens });
  if (auth) { qs.set("maker", maker); for (const [n, v] of Object.entries(auth)) qs.set(n, v); }
  const es = new EventSource(withBase(`/api/live/stream?${qs}`));
  const live: Live = { es, maker, chain, tokens, ok: false, withOrders: !!auth };
  streams.set(k, live);
  es.addEventListener("ready", () => { live.ok = true; });
  es.addEventListener("p", (e) => {
    try { const d = JSON.parse((e as MessageEvent).data); onStreamPrice(maker, chain, String(d.t), Number(d.p), Number(d.m)); } catch { /* malformed */ }
  });
  es.addEventListener("o", (e) => {
    try { onStreamOrder(maker, JSON.parse((e as MessageEvent).data) as ConditionOrder); } catch { /* malformed */ }
  });
  es.onerror = () => {
    live.ok = false;
    // CLOSED = the server refused (a non-200): poll instead and retry later. CONNECTING = it reconnects itself.
    if (es.readyState === EventSource.CLOSED) { streams.delete(k); streamFailedAt.set(k, Date.now()); void localTick(maker); }
  };
}
function closeStreams(maker: string) {
  for (const [k, s] of streams) if (s.maker === maker) { s.es.close(); streams.delete(k); }
  for (const k of opening) if (k.startsWith(`${maker}|`)) opening.delete(k);
}
async function runFeed(maker: string) {
  const f = feeds.get(maker);
  if (!f || f.running) return;
  clearTimeout(f.timer);
  if (typeof document !== "undefined" && document.hidden) return; // resumes on visibilitychange
  // Only poll once the user has a capability (set on their first Advanced action); a read never prompts.
  if (cachedConditionAuth(maker)) {
    f.running = true;
    f.ctrl = new AbortController();
    try {
      f.data = await listConditions(maker, f.ctrl.signal);
      f.err = "";
      applyLocal(f);
    } catch (e) {
      if ((e as Error).name !== "AbortError") f.err = (e as Error).message;
    } finally {
      f.running = false;
    }
    if (!feeds.has(maker)) return;
    for (const s of f.subs) s(f.data, f.err);
    if (!f.priceTimer && !localRunning.has(maker)) void localTick(maker);
  }
  f.timer = setTimeout(() => void runFeed(maker), feedDelay(f, maker));
}
const kickAll = () => { for (const m of feeds.keys()) void runFeed(m); };
let listening = false;
function listen() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  const vis = () => { if (!document.hidden) kickAll(); };
  document.addEventListener("visibilitychange", vis);
  window.addEventListener("unipad:live-conditions", kickAll);
  window.addEventListener(authEventName, kickAll);
  window.addEventListener(SESSION_EVENT, kickAll);
}

/** One wallet's conditional orders (open + history), from the shared per-wallet poller. */
export function useConditions(maker: string | undefined, interval = 15000) {
  const [data, setData] = useState<CondData | null>(null);
  const [error, setError] = useState("");
  const [key, setKey] = useState(0);
  const retry = useCallback(() => setKey((k) => k + 1), []);
  useEffect(() => {
    setData(null);
    setError("");
    if (!maker) return;
    const m = maker.toLowerCase();
    listen();
    let f = feeds.get(m);
    const fresh = !f;
    if (!f) { f = { subs: new Set(), intervals: new Map(), data: null, err: "", running: false }; feeds.set(m, f); }
    const id = Symbol();
    const sub = (d: CondData | null, err: string) => { setData(d); setError(err); };
    f.subs.add(sub);
    f.intervals.set(id, interval);
    if (f.data) setData(f.data);
    if (fresh || key) void runFeed(m);
    return () => {
      const g = feeds.get(m);
      if (!g) return;
      g.subs.delete(sub);
      g.intervals.delete(id);
      if (!g.subs.size) { clearTimeout(g.timer); clearTimeout(g.priceTimer); g.ctrl?.abort(); closeStreams(m); feeds.delete(m); }
    };
  }, [maker, interval, key]);
  return { data, error, retry };
}

/** The price the watcher itself compares (/api/live/conditions?quote=), every few seconds. Works for
 *  any Arc token, including other launchpads' (KyberSwap-routed) ones. */
export function useWatchedQuote(chain: string, token: string, everyMs = 3000): { priceUsd: number; mcapUsd: number } | null {
  return useWatchedQuoteState(chain, token, everyMs).q;
}
/** useWatchedQuote plus whether the server has answered yet: "no live price" is only true once it has (a first read of
 *  a token nobody watched took up to 21 s on prod, 2026-11-08, and the ticket said "No live price" the whole time). */
export function useWatchedQuoteState(chain: string, token: string, everyMs = 3000): { q: { priceUsd: number; mcapUsd: number } | null; answered: boolean } {
  const [q, setQ] = useState<{ priceUsd: number; mcapUsd: number } | null>(null);
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    setQ(null);
    setAnswered(false);
    if (!chain || !/^0x[0-9a-fA-F]{40}$/.test(token)) return;
    let dead = false;
    let t: ReturnType<typeof setTimeout>;
    const run = async () => {
      if (typeof document === "undefined" || !document.hidden) {
        try {
          const r = await fetch(withBase(`/api/live/conditions?quote=${token}&chain=${encodeURIComponent(chain)}`), { cache: "no-store" });
          const d = r.ok ? await r.json() : null;
          if (!dead && d?.quote?.priceUsd > 0) setQ({ priceUsd: d.quote.priceUsd, mcapUsd: d.quote.mcapUsd || 0 });
          if (!dead && r.ok) setAnswered(true);
        } catch { /* keep the last price */ }
      }
      if (!dead) t = setTimeout(run, everyMs);
    };
    void run();
    return () => { dead = true; clearTimeout(t); };
  }, [chain, token, everyMs]);
  return { q, answered };
}

/** A DCA round is due now (time-based; the watcher doesn't flag these — the client computes it). */
export const dcaRoundDue = (o: ConditionOrder, now = Date.now()): boolean => o.kind === "dca" && o.status === "armed" && !!o.dca && !o.dca.paused && now >= o.dca.nextAt && o.dca.done < o.dca.rounds;
/** Can the user execute this order right now? (a crossed price trigger, or a due DCA round) */
export const isExecutable = (o: ConditionOrder, now = Date.now()): boolean => o.status === "triggered" || dcaRoundDue(o, now);

export interface ExecuteRequest {
  chain: string;
  token: string;
  side: "buy" | "sell";
  amount: string;
  id: string;
  symbol: string;
}
/** Ask the host trade ticket to open Market mode prefilled for this order's one-tap execution. The
 *  host (ArcVenueTrade / TradePanel) listens, switches to Market, sets the side + amount, and calls
 *  consumeCondition() after the user signs the trade. */
export function requestExecute(o: ConditionOrder): void {
  if (typeof window === "undefined") return;
  const detail: ExecuteRequest = { chain: o.chain, token: o.token, side: o.side, amount: String(o.amount), id: o.id, symbol: o.symbol };
  window.dispatchEvent(new CustomEvent<ExecuteRequest>("unipad:execute-condition", { detail }));
}
export const EXECUTE_EVENT = "unipad:execute-condition";

/** Headers for /api/push on behalf of `maker` (prompting one signature if needed). */
export async function pushAuthHeaders(maker: string): Promise<Record<string, string>> {
  await ensureConditionAuth(maker);
  return authHeaders(maker) ?? {};
}

/** Arriving from an alert (`?execute=<order id>`, in-app toast or browser push): once this wallet's
 *  orders have loaded, open that order's prefilled trade ONCE and drop the param. Call it AFTER the
 *  host registered its EXECUTE_EVENT listener (effects run in declaration order). */
export function useExecuteFromUrl(open: ConditionOrder[] | undefined, token: string): void {
  useEffect(() => {
    if (typeof window === "undefined" || !open?.length) return;
    const u = new URL(window.location.href);
    const id = u.searchParams.get("execute");
    if (!id) return;
    const o = open.find((x) => x.id === id && x.token.toLowerCase() === token.toLowerCase());
    if (!o || !isExecutable(o)) return;
    u.searchParams.delete("execute");
    window.history.replaceState(window.history.state, "", u.toString());
    requestExecute(o);
    document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [open, token]);
}
