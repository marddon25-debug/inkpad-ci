"use client";
// One Starknet wallet connection shared by every component on the page (a tiny external store),
// remembered per browser so a returning visitor is reconnected without a prompt when the wallet
// allows it.
import { useEffect, useSyncExternalStore } from "react";
import { connect, onWalletsChange, walletsFor, watchStarknetAccount, type Connected, type FoundWallet, type LocalStarknetSigner } from "./communityWallets";
import { memberId } from "@/lib/community";

const KEY = "pad:starknet:wallet:v1";
let state: { conn: Connected | null; wallets: FoundWallet[] } = { conn: null, wallets: [] };
const subs = new Set<() => void>();
const set = (s: Partial<typeof state>) => {
  state = { ...state, ...s };
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

function refreshWallets() {
  set({ wallets: walletsFor("starknet") });
}

let started = false;
function start() {
  if (started || typeof window === "undefined") return;
  started = true;
  refreshWallets();
  onWalletsChange(refreshWallets);
  // Injected wallets appear a little after load.
  setTimeout(refreshWallets, 600);
  setTimeout(refreshWallets, 2000);
}

let unwatch: (() => void) | null = null;
function adopt(c: Connected) {
  unwatch?.();
  set({ conn: c });
  // Follow the wallet: a switched account replaces this one everywhere (routes, balances,
  // what gets signed); disconnecting in the wallet disconnects here.
  unwatch = watchStarknetAccount(c.wallet, (a) => {
    if (!state.conn || state.conn.wallet.id !== c.wallet.id) return;
    if (!a) return disconnectStarknet();
    if (memberId("starknet", a) && BigInt(a) !== BigInt(state.conn.address)) set({ conn: { ...state.conn, address: a } });
  });
}

/** The connected Starknet wallet right now (for non-React callers such as the bundle adapter). */
export const currentStarknetConnection = (): Connected | null => state.conn;

export async function connectStarknet(w: FoundWallet): Promise<Connected> {
  const c = await connect(w);
  if (!memberId("starknet", c.address)) throw new Error(`${w.name} returned an address that isn't a Starknet one`);
  adopt(c);
  try {
    localStorage.setItem(KEY, w.id);
  } catch {
    /* private mode */
  }
  return c;
}

/** The STARKPad account an EVM / Solana wallet opened (lib/client/virtualStarknet.ts): becomes THE connected Starknet
 *  wallet for every panel (swap, bridge recipient, orders, bundle desk). Only its id is remembered, never the key. */
export const VIRTUAL_WALLET_ID = "virtual:starkpad";
export function adoptVirtualStarknet(local: LocalStarknetSigner, label = "STARKPad account", id = VIRTUAL_WALLET_ID): Connected {
  const c: Connected = { wallet: { id, name: label, icon: "", kind: "starknet", local }, address: local.address };
  adopt(c);
  // A linked account (lib/client/linkedStarknet.ts) is re-adopted from the EVM wallet on each load: not remembered.
  if (id !== VIRTUAL_WALLET_ID) return c;
  try {
    localStorage.setItem(KEY, VIRTUAL_WALLET_ID);
  } catch {
    /* private mode */
  }
  return c;
}
/** The Starknet wallet this browser remembers ("" when none): a linked account never takes its place. */
export function rememberedStarknetWalletId(): string {
  try { return localStorage.getItem(KEY) ?? ""; } catch { return ""; }
}
/** True when the remembered wallet can come back by itself: an extension, or a STARKPad account whose encrypted copy is
 *  still in THIS tab (lib/client/virtualStarknet.ts SESSION_KEY). In a new tab that copy is gone and only a signature
 *  reopens the account, so it is not a wallet that is "reconnecting". */
export function starknetWalletReturning(): boolean {
  const id = rememberedStarknetWalletId();
  if (id !== VIRTUAL_WALLET_ID) return !!id;
  try { return !!sessionStorage.getItem("starkpad:sn-account:v1"); } catch { return false; }
}
export const isVirtualConnection = (c: Connected | null | undefined) => !!c?.wallet.local;

/** Called when a STARKPad account (the in-tab one) is disconnected: lib/client/virtualStarknet.ts registers its lock, so
 *  disconnecting the account from ANY button forgets its key in this tab (memory + session copy), not only hides it. */
let onVirtualGone: (() => void) | null = null;
export function setVirtualDisconnectHook(f: () => void) { onVirtualGone = f; }

export function disconnectStarknet() {
  const was = state.conn;
  unwatch?.();
  unwatch = null;
  set({ conn: null });
  if (was?.wallet.id === VIRTUAL_WALLET_ID) onVirtualGone?.();
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* private mode */
  }
}

// ONE quiet reconnect per page load, shared by every component: no duplicate wallet requests,
// no pop-ups, and a wallet that says no (locked, not authorised) just leaves the button there.
let reconnectTried = false;
function reconnectOnce(wallets: FoundWallet[]) {
  if (reconnectTried || state.conn) return;
  let id = "";
  try {
    id = localStorage.getItem(KEY) ?? "";
  } catch {
    /* none */
  }
  if (id === VIRTUAL_WALLET_ID) {
    // This tab's encrypted session copy, if any (closed tab = gone; then the panel asks for one signature again).
    reconnectTried = true;
    void import("./virtualStarknet").then((m) => m.restoreVirtualStarknet()).catch(() => null);
    return;
  }
  const w = id ? wallets.find((x) => x.id === id) : undefined;
  if (!w) return;
  reconnectTried = true;
  connect(w, { silent: true })
    .then((c) => {
      if (!state.conn && memberId("starknet", c.address)) adopt(c);
    })
    .catch(() => {
      /* stays disconnected; remembered for next time */
    });
}

export function useStarknetWallet() {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => {
    start();
  }, []);
  // Reconnect the remembered wallet once it registers, quietly and only once.
  useEffect(() => {
    reconnectOnce(s.wallets);
  }, [s.wallets]);
  return { conn: s.conn, wallets: s.wallets, address: s.conn?.address ? "0x" + BigInt(s.conn.address).toString(16).padStart(64, "0") : "" };
}
