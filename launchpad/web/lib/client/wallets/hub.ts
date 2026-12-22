"use client";
// The ONE wallet store every page shares: which network is connected through which wallet, the
// connect sheet's open state, and the one connect in flight. Deliberately light (no wallet SDK
// imports) so the per-ecosystem hooks (lib/sol/wallet.ts, lib/stellar/wallet.ts, the Sui and
// Aptos providers) can import it to stay in step with the sheet:
//
//   report(net, conn)   a page hook or the host saw a connection appear / go away (no echo)
//   onIntent(net, cb)   the sheet connected or disconnected a network; page hooks follow it
//
// Persisted: wallet ids + public addresses only (lib/client/wallets/core.ts), in localStorage
// behind try/catch. No key, seed or signature is ever held here.
import { isWalletNetwork } from "@/lib/walletChains";
import { isAddressFor, normalizeAddress, parseRemembered, serializeRemembered, STORE_KEY, walletBrand, type Network, type RememberedMap } from "./core";

export interface Conn {
  /** Brand id (core.walletBrand). */
  brand: string;
  /** The wallet's own name as its adapter knows it ("Phantom", "MetaMask (Starknet Snap)"). */
  name: string;
  icon: string;
  address: string;
}

export type StepState = "pending" | "connecting" | "done" | "skipped" | "failed";

export interface SheetState {
  open: boolean;
  view: "connect" | "account";
  /** Opened for one network ("Connect Solana"): only wallets covering it are listed. */
  filter: Network | null;
  /** The network the page you opened it from trades with (connectFlow.preferredNetwork): one tap connects it. */
  prefer?: Network | null;
  /** Opened by a Connect button: with exactly one installed wallet for that network, connect it at once. */
  auto?: boolean;
}

export interface NetValue { usd: number | null; unread?: string; detail?: string; /** chains read, of how many asked */ read?: number; of?: number }

export interface HubState {
  conns: Partial<Record<Network, Conn>>;
  /** Remembered from earlier visits (not yet confirmed by the wallet this page load). */
  remembered: RememberedMap;
  /** Silent reconnects still running. */
  restoring: Network[];
  sheet: SheetState;
  /** The connect in flight: ONE network through one wallet (adapters.ts connectOne). */
  progress: { brand: string; steps: Partial<Record<Network, { state: StepState; error?: string }>> } | null;
  values: { at: number; nets: Partial<Record<Network, NetValue>> } | null;
  /** The last connect made from the sheet (NetworkSwitch then moves an EVM wallet onto the page's chain, once). */
  justConnected?: { net: Network; at: number } | null;
}

let state: HubState = {
  conns: {},
  remembered: {},
  restoring: [],
  sheet: { open: false, view: "connect", filter: null },
  progress: null,
  values: null,
};
let loaded = false;
const subs = new Set<() => void>();

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    state = { ...state, remembered: parseRemembered(window.localStorage.getItem(STORE_KEY)) };
  } catch {
    /* storage off: nothing remembered */
  }
}

export function getHub(): HubState {
  load();
  return state;
}
const SERVER: HubState = state;
export const getHubServer = (): HubState => SERVER;

export function subscribeHub(f: () => void): () => void {
  subs.add(f);
  return () => { subs.delete(f); };
}

function set(patch: Partial<HubState>) {
  load();
  state = { ...state, ...patch };
  subs.forEach((f) => f());
}

function persist(remembered: RememberedMap) {
  try {
    window.localStorage.setItem(STORE_KEY, serializeRemembered(remembered));
  } catch {
    /* private mode */
  }
}

/** A connection appeared (or went away: `null`). Called by the host and by page hooks; it never
 *  fires an intent, so a page reporting its own connect cannot loop back into itself. */
export function report(net: Network, c: Omit<Conn, "brand"> & { brand?: string } | null) {
  load();
  const cur = state.conns[net];
  if (!c) {
    if (!cur && !state.remembered[net]) return;
    const conns = { ...state.conns };
    delete conns[net];
    const remembered = { ...state.remembered };
    delete remembered[net];
    persist(remembered);
    set({ conns, remembered, restoring: state.restoring.filter((n) => n !== net) });
    return;
  }
  c = { ...c, address: normalizeAddress(net, c.address) };
  if (!isAddressFor(net, c.address)) return; // never store what is not a public address
  const brand = c.brand || walletBrand(c.name);
  if (cur && cur.address === c.address && cur.name === c.name && (cur.icon || !c.icon)) {
    if (state.restoring.includes(net)) set({ restoring: state.restoring.filter((n) => n !== net) });
    return;
  }
  const conn: Conn = { brand, name: c.name, icon: c.icon || cur?.icon || "", address: c.address };
  const remembered = { ...state.remembered, [net]: { brand, name: c.name, address: c.address } };
  persist(remembered);
  set({ conns: { ...state.conns, [net]: conn }, remembered, restoring: state.restoring.filter((n) => n !== net) });
}

export function setRestoring(nets: Network[]) {
  set({ restoring: nets });
}
export function doneRestoring(net: Network) {
  if (state.restoring.includes(net)) set({ restoring: state.restoring.filter((n) => n !== net) });
}

/** Forget a remembered wallet that can no longer reconnect (uninstalled, revoked). */
export function forget(net: Network) {
  if (!state.remembered[net]) return;
  const remembered = { ...state.remembered };
  delete remembered[net];
  persist(remembered);
  set({ remembered });
}

// ── Intents: the sheet asked for a network to (dis)connect ──────────────────────────────────
export type Intent = { type: "connect"; conn: Conn } | { type: "disconnect" };
const intentSubs = new Map<Network, Set<(i: Intent) => void>>();

export function onIntent(net: Network, cb: (i: Intent) => void): () => void {
  let s = intentSubs.get(net);
  if (!s) { s = new Set(); intentSubs.set(net, s); }
  s.add(cb);
  return () => { s!.delete(cb); };
}
export function emitIntent(net: Network, i: Intent) {
  intentSubs.get(net)?.forEach((f) => { try { f(i); } catch { /* a page hook's problem, not the sheet's */ } });
}

// ── The sheet ────────────────────────────────────────────────────────────────────────────
export function openWalletSheet(o: { network?: Network | null; view?: SheetState["view"]; prefer?: Network | null; auto?: boolean } = {}) {
  const anyConn = Object.keys(state.conns).length > 0;
  // A network outside the wallet allowlist (lib/walletChains.ts) opens the plain sheet instead.
  const network = o.network && isWalletNetwork(o.network) ? o.network : null;
  const prefer = o.prefer && isWalletNetwork(o.prefer) ? o.prefer : null;
  const view = o.view ?? (network ? "connect" : anyConn ? "account" : "connect");
  set({ sheet: { open: true, view, filter: network, prefer, auto: !!o.auto && view === "connect" } });
}
export function markJustConnected(net: Network) {
  set({ justConnected: { net, at: Date.now() } });
}
export function setSheet(p: Partial<SheetState>) {
  set({ sheet: { ...state.sheet, ...p } });
}
export function closeWalletSheet() {
  set({ sheet: { ...state.sheet, open: false } });
}

export function setProgress(p: HubState["progress"]) {
  set({ progress: p });
}
export function setValues(v: HubState["values"]) {
  set({ values: v });
}

// ── Legacy per-ecosystem "last wallet" keys ──────────────────────────────────────────────────
// The existing page hooks reconnect from their own keys on load. Writing them when the sheet
// connects means a page that mounts later (navigation, reload) reconnects to the same wallet
// without a prompt; clearing them on disconnect keeps it disconnected there too.
export const LEGACY_KEYS = {
  solana: "pad:sol:wallet:v1",
  stellar: "pad:stl:wallet:v1",
  aptos: "AptosWalletName",
  sui: "sui-dapp-kit:wallet-connection-info",
} as const;

export function writeLegacy(net: Network, c: { name: string; id?: string; address: string } | null) {
  try {
    const ls = window.localStorage;
    if (net === "solana") c ? ls.setItem(LEGACY_KEYS.solana, c.name) : ls.removeItem(LEGACY_KEYS.solana);
    else if (net === "stellar") c ? ls.setItem(LEGACY_KEYS.stellar, c.id ?? c.name) : ls.removeItem(LEGACY_KEYS.stellar);
    else if (net === "aptos") c ? ls.setItem(LEGACY_KEYS.aptos, c.name) : ls.removeItem(LEGACY_KEYS.aptos);
    else if (net === "sui") {
      // dapp-kit's zustand-persist shape: its autoConnect reconnects to exactly this pair, silently.
      if (c) ls.setItem(LEGACY_KEYS.sui, JSON.stringify({ state: { lastConnectedWalletName: c.id ?? c.name, lastConnectedAccountAddress: c.address }, version: 0 }));
      else ls.removeItem(LEGACY_KEYS.sui);
    }
  } catch {
    /* storage off */
  }
}

/** The wallet a legacy key remembers (for visitors who connected before the shared sheet existed). */
export function readLegacy(net: Network): string {
  try {
    const ls = window.localStorage;
    if (net === "solana") return ls.getItem(LEGACY_KEYS.solana) ?? "";
    if (net === "stellar") return ls.getItem(LEGACY_KEYS.stellar) ?? "";
    if (net === "aptos") {
      const v = ls.getItem(LEGACY_KEYS.aptos) ?? "";
      // The Aptos adapter stores the bare name; older versions JSON-quoted it.
      return v.startsWith('"') ? (JSON.parse(v) as string) : v;
    }
    if (net === "sui") {
      const j = JSON.parse(ls.getItem(LEGACY_KEYS.sui) ?? "null") as { state?: { lastConnectedWalletName?: string } } | null;
      return j?.state?.lastConnectedWalletName ?? "";
    }
  } catch {
    /* storage off or malformed */
  }
  return "";
}
