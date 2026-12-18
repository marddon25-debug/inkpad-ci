"use client";
// Live wallet balances for the bridges, the swap and the Starknet portfolio: React hooks over the
// shared store (lib/client/balanceStore.ts) plus every trigger that should re-read a balance.
//
//   useLiveBalance(chain, token, owner)      one balance, any chain the bridges read
//   useStarknetBalances(owner, tokens)       every Starknet holding of an owner: ONE request per
//                                            refresh for every panel on the page (tokens unioned)
//   useSourceBalance(chain, token, owner)    a bridge-in source balance + the gas coin + gas price
//   afterTx(match, confirmed?)               a transaction we sent: read now, on confirm, +3 s, +10 s
//
// Triggers: connect / disconnect / account switch (the shared wallet hub, plus the providers' own
// accountsChanged / chainChanged / accountChanged events), the tab becoming visible, window focus,
// coming back online, and a 10 s poll while visible (paused while hidden). Wallet events go
// through onWalletChange() below: the one place to switch when the wallet layer changes.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { getWallets } from "@wallet-standard/app";
import { withBase } from "@/lib/basePath";
import { CORE_TOKENS } from "@/lib/starknet/constants";
import { getHub, subscribeHub } from "./wallets/hub";
import { createBalanceStore, EMPTY_SNAP, type BalanceSnap, type SubOpts } from "./balanceStore";

export type { BalanceSnap } from "./balanceStore";

/** The page's one store. */
export const balances = createBalanceStore();

/** Poll periods while the tab is visible, ms. */
export const LIVE_EVERY = { evm: 2_500, starknet: 4_000, solana: 2_500 } as const; // "updates by itself" (owner, 2026-10-26)

export const afterTx = (match: string | string[], confirmed?: Promise<unknown>) => balances.afterTx(match, confirmed);
export const refreshBalances = (match?: string | string[]) => balances.refresh(match);

// ── Wallet events (adapter) ─────────────────────────────────────────────────────────────────
type Listener = (net: "evm" | "starknet" | "solana" | "any") => void;
const listeners = new Set<Listener>();
/** Connect, disconnect and account/chain switches, from wherever the page learns of them. */
export function onWalletChange(cb: Listener): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
const emit: Listener = (net) => listeners.forEach((f) => { try { f(net); } catch { /* a listener's problem */ } });

type EventSource = { on?: (e: string, f: (...a: unknown[]) => void) => unknown; addListener?: (e: string, f: (...a: unknown[]) => void) => unknown };
const hooked = new WeakSet<object>();
function listen(o: unknown, events: string[], net: "evm" | "starknet" | "solana") {
  if (!o || typeof o !== "object" || hooked.has(o)) return;
  const src = o as EventSource;
  const on = typeof src.on === "function" ? src.on.bind(src) : typeof src.addListener === "function" ? src.addListener.bind(src) : null;
  if (!on) return;
  hooked.add(o);
  for (const e of events) {
    try { on(e, () => emit(net)); } catch { /* a provider that refuses listeners */ }
  }
}

/** The injected providers, hooked once each (extensions inject late: called again on mount). */
function wireProviders() {
  if (typeof window === "undefined") return;
  const w = window as unknown as Record<string, unknown> & { ethereum?: { providers?: unknown[] }; phantom?: { solana?: unknown; ethereum?: unknown }; backpack?: { solana?: unknown } };
  listen(w.ethereum, ["accountsChanged", "chainChanged", "connect", "disconnect"], "evm");
  (w.ethereum?.providers ?? []).forEach((p) => listen(p, ["accountsChanged", "chainChanged"], "evm"));
  listen(w.phantom?.ethereum, ["accountsChanged", "chainChanged"], "evm");
  for (const k of Object.keys(window)) if (/^starknet(_[a-z0-9]+)?$/i.test(k)) listen(w[k], ["accountsChanged", "networkChanged"], "starknet");
  [w.phantom?.solana, w.solana, w.solflare, w.backpack?.solana].forEach((p) => listen(p, ["accountChanged", "connect", "disconnect"], "solana"));
  // Wallet Standard wallets (Phantom, Solflare, Ready, Braavos…): their "change" event.
  try {
    for (const sw of getWallets().get()) {
      if (hooked.has(sw)) continue;
      const ev = sw.features["standard:events"] as { on?: (e: "change", f: () => void) => () => void } | undefined;
      if (!ev?.on) continue;
      hooked.add(sw);
      const net = sw.chains.some((c) => c.startsWith("solana:")) ? "solana" : sw.chains.some((c) => c.startsWith("starknet:")) || "starknet:walletApi" in sw.features ? "starknet" : "any";
      ev.on("change", () => emit(net));
    }
  } catch { /* no registry */ }
}

let wired = false;
function wire() {
  if (typeof window === "undefined") return;
  wireProviders();
  if (wired) return;
  wired = true;
  const wake = () => balances.wake();
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);
  try {
    getWallets().on("register", () => wireProviders());
  } catch { /* no registry */ }
  // The shared wallet hub (useWallets): any address appearing, changing or going away.
  let last = "";
  const sig = () => Object.entries(getHub().conns).map(([n, c]) => `${n}:${c?.address ?? ""}`).sort().join("|");
  last = sig();
  subscribeHub(() => {
    const now = sig();
    if (now !== last) { last = now; emit("any"); }
  });
  onWalletChange((net) => void balances.refresh(net === "any" ? undefined : net));
}

// ── The generic hook ────────────────────────────────────────────────────────────────────────
export type Live<T> = BalanceSnap<T> & { refresh: () => Promise<void> };

export function useBalanceEntry<T>(key: string | null, opts: SubOpts<T>): Live<T> {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const wantKey = (opts.want ?? []).join(",");
  const tagKey = (opts.tags ?? []).join(",");
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!key) return () => {};
      wire();
      const o = optsRef.current;
      return balances.subscribe<T>(key, { ...o, read: (w, c) => optsRef.current.read(w, c) }, notify);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, wantKey, tagKey, opts.every],
  );
  const snap = useSyncExternalStore(subscribe, () => (key ? balances.get<T>(key) : (EMPTY_SNAP as BalanceSnap<T>)), () => EMPTY_SNAP as BalanceSnap<T>);
  const refresh = useCallback(() => (key ? balances.refresh(key) : Promise.resolve()), [key]);
  return useMemo(() => ({ ...snap, refresh }), [snap, refresh]);
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { cache: "no-store" });
  const text = await r.text();
  let j: unknown;
  try { j = JSON.parse(text); } catch { throw new Error(r.ok ? "unreadable response" : `HTTP ${r.status}`); }
  const err = (j as { error?: unknown })?.error;
  if (!r.ok || (typeof err === "string" && err)) throw new Error(typeof err === "string" && err ? err : `HTTP ${r.status}`);
  return j as T;
}

// ── Starknet: every holding of one owner, shared ────────────────────────────────────────────
export interface SnHolding { address: string; symbol: string; name: string; decimals: number; raw: string; amount: number; usd?: number; launched?: boolean; curve?: boolean; logo?: string }
export interface SnBalances { block: number; holdings: SnHolding[] }
export const snKey = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
const CORE = new Set(CORE_TOKENS.map((t) => snKey(t.address)));
/** The server reads at most 20 extras per request (lib/server/starknet/tokens.ts). */
const SN_EXTRA_MAX = 20;

export function useStarknetBalances(owner: string | null | undefined, tokens: (string | null | undefined)[] = [], every: number = LIVE_EVERY.starknet): Live<SnBalances> {
  const o = owner ? snKey(owner) : "";
  // Core tokens are always read: only the others go in `extra`.
  const tokenKey = tokens.map((t) => (t ? snKey(t) : "")).join(",");
  const want = useMemo(() => [...new Set(tokenKey.split(",").filter((t) => t && t !== "0x0" && !CORE.has(t)))].sort(), [tokenKey]);
  return useBalanceEntry<SnBalances>(o && o !== "0x0" ? `sn:${o}` : null, {
    every,
    want,
    tags: ["starknet", o],
    read: async (all) => {
      const base = `/api/starknet/balances?owner=${o}`;
      if (all.length <= SN_EXTRA_MAX) return getJson<SnBalances>(withBase(all.length ? `${base}&extra=${all.join(",")}` : base));
      // More extras than one request carries: split, merge (rare: a long held-token list).
      const parts: string[][] = [];
      for (let i = 0; i < all.length; i += SN_EXTRA_MAX) parts.push(all.slice(i, i + SN_EXTRA_MAX));
      const got = await Promise.all(parts.map((p) => getJson<SnBalances>(withBase(`${base}&extra=${p.join(",")}`))));
      const seen = new Map<string, SnHolding>();
      for (const g of got) for (const h of g.holdings) seen.set(snKey(h.address), h);
      return { block: Math.max(...got.map((g) => g.block)), holdings: [...seen.values()] };
    },
  });
}

/** One token's holding out of the shared read (undefined = not read yet / not covered). */
export function snHolding(b: SnBalances | null, token: string | null | undefined): SnHolding | undefined {
  if (!b || !token) return undefined;
  const k = snKey(token);
  return b.holdings.find((h) => snKey(h.address) === k);
}

// ── Bridge-in source balance (EVM / Solana) through the route server ───────────────────────
export interface SourceBalRaw { raw: string; gasReserveRaw: string; gasRaw?: string | null; gasPriceRaw?: string; gasDecimals?: number }
export interface SourceBal { raw: bigint; gasReserveRaw: bigint; gasRaw: bigint | null; gasPriceRaw: bigint; gasDecimals: number }
const ownerKey = (a: string) => (/^0x[0-9a-fA-F]+$/.test(a) ? a.toLowerCase() : a);

export function useSourceBalance(chain: { key: string; kind: string } | null | undefined, token: string | null | undefined, owner: string | null | undefined, every?: number): Live<SourceBal> {
  const ok = !!chain && !!token && !!owner && chain.kind !== "deposit";
  const net = chain?.kind === "solana" ? "solana" : "evm";
  const live = useBalanceEntry<SourceBalRaw>(ok ? `src:${chain!.key}:${ownerKey(token!)}:${ownerKey(owner!)}` : null, {
    every: every ?? LIVE_EVERY[net],
    tags: [net, ownerKey(owner ?? "")],
    read: () => getJson<SourceBalRaw>(withBase(`/api/starknet/route?balance=${chain!.key}&token=${token}&owner=${owner}`)),
  });
  const v = live.value;
  const value = useMemo<SourceBal | null>(() => (v ? { raw: BigInt(v.raw), gasReserveRaw: BigInt(v.gasReserveRaw || "0"), gasRaw: v.gasRaw == null ? null : BigInt(v.gasRaw), gasPriceRaw: BigInt(v.gasPriceRaw || "0"), gasDecimals: v.gasDecimals ?? 18 } : null), [v]);
  return { ...live, value };
}

/** One balance, whichever chain: Starknet (`chain` = "starknet"), else a bridge-in source chain.
 *  Raw units; `value` stays the last good read while `refreshing` / `stale`. */
export function useLiveBalance(chain: { key: string; kind: string } | "starknet" | null | undefined, token: string | null | undefined, owner: string | null | undefined): BalanceSnap<bigint> & { refresh: () => Promise<void> } {
  const sn = chain === "starknet";
  const s = useStarknetBalances(sn ? owner : null, sn ? [token] : []);
  const src = useSourceBalance(sn ? null : (chain as { key: string; kind: string } | null | undefined), token, owner);
  const h = sn ? snHolding(s.value, token) : undefined;
  const live = sn ? s : src;
  // A token the last read did not cover is unknown (null), never 0.
  const value = sn ? (h ? BigInt(h.raw) : null) : src.value?.raw ?? null;
  return { value, at: live.at, refreshing: live.refreshing, stale: live.stale, error: live.error, refresh: live.refresh };
}

// ── Solana: follow an account switch inside the wallet ──────────────────────────────────────
type StdWallet = { features: Record<string, unknown>; accounts?: readonly { address: string }[] };
/** Calls `cb` with the wallet's current first account whenever it changes (Wallet Standard
 *  "change"), or "" when the wallet disconnected. */
export function watchStandardAccounts<A extends { address: string }>(w: StdWallet | undefined, cb: (account: A | null) => void): () => void {
  const ev = w?.features["standard:events"] as { on?: (e: "change", f: (p: { accounts?: readonly A[] }) => void) => () => void } | undefined;
  if (!ev?.on) return () => {};
  const off = ev.on("change", (p) => { if (p.accounts) cb(p.accounts[0] ?? null); });
  return () => { try { off(); } catch { /* gone */ } };
}

/** Hook every trigger without reading anything (a page that only wants the events wired). */
export function useLiveBalanceEvents() {
  useEffect(() => { wire(); }, []);
}
