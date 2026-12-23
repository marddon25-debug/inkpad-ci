"use client";
// One adapter per ecosystem behind the shared sheet: find the installed wallets, connect one
// (optionally silently, for the reconnect on load), disconnect it. Connect UX only: nothing in
// this file signs anything. Every signing path keeps its own code (wagmi for EVM, the Starknet
// store, lib/sol, dapp-kit, the Aptos adapter, the NEAR selector, lib/stellar, lib/tron) and
// these adapters drive the SAME wallet objects, so a wallet connected here is the wallet those
// paths sign with.
//
// The heavy SDKs (NEAR wallet selector, Stellar Wallets Kit, TronLink adapter) load only when the
// sheet opens or a remembered connection needs them.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { walletsFor, onWalletsChange, type FoundWallet } from "@/lib/client/communityWallets";
import { connectStarknet, disconnectStarknet } from "@/lib/client/starknetWallet";
import { NEAR_CHAINS, NEAR_LIVE, type NearConfig } from "@/lib/chains";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { isWalletNetwork } from "@/lib/walletChains";
import {
  brandFromEthFlags, catalogEntry, connectChoices, groupWallets, isAddressFor, normalizeAddress, walletBrand, INJECTED_HINTS, NETWORKS,
  type DetectedWallet, type Network, type WalletGroup,
} from "./core";
import {
  closeWalletSheet, doneRestoring, emitIntent, getHub, markJustConnected, readLegacy, report, setProgress, setRestoring, writeLegacy,
  type Conn, type StepState,
} from "./hub";
import { classifyConnectError, connectProblemText } from "./connectFlow";
import { stillConnectedVerdict } from "./stillConnected";

// ── Detected wallets, per network ──────────────────────────────────────────────────────────
let detected: Partial<Record<Network, DetectedWallet[]>> = {};
let groupsCache: WalletGroup[] = [];
/** Brands whose injected global is on `window` (INJECTED_HINTS) - installed, even when no
 *  adapter has found a connectable entry for them yet (locked, or injected after load). */
let hinted: string[] = [];
const detSubs = new Set<() => void>();
function regroup() {
  // The NEAR selector reports every module "available", extension or not. A brand the support
  // table calls an EXTENSION (Nightly, Sender) is real only when its extension is actually here
  // (another network found it, or its global is injected); otherwise it is not listed.
  const groups = groupWallets(NETWORKS.flatMap((n) => detected[n] ?? [])).filter((g) => {
    const cat = catalogEntry(g.id);
    const onlyWebEntries = g.networks.length > 0 && g.networks.every((n) => g.entries[n]?.web);
    return !(cat && !cat.web && onlyWebEntries && !hinted.includes(g.id));
  });
  const have = new Set(groups.map((g) => g.id));
  // Hinted-only brands are listed as installed with nothing to connect yet: the sheet says
  // "unlock it" and re-scans, rather than pretending the wallet is not there.
  for (const id of hinted) {
    const cat = catalogEntry(id);
    if (!have.has(id) && cat && !cat.web) groups.push({ id, name: cat.name, icon: "", networks: [], entries: {}, web: false });
  }
  groupsCache = groups;
  detSubs.forEach((f) => f());
}
function setDetected(net: Network, list: DetectedWallet[]) {
  const prev = detected[net] ?? [];
  if (prev.length === list.length && prev.every((d, i) => d.key === list[i].key && d.icon === list[i].icon && d.name === list[i].name)) return;
  detected = { ...detected, [net]: list };
  regroup();
}
/** The injected globals (INJECTED_HINTS) present right now. */
function scanInjected() {
  if (typeof window === "undefined") return;
  const w = window as unknown as Record<string, unknown>;
  const found = new Set<string>();
  for (const h of INJECTED_HINTS) if (w[h.global] != null) found.add(h.brand);
  // A legacy window.ethereum (no EIP-6963 announcement) is named by its flags.
  const eth = brandFromEthFlags(w.ethereum as Record<string, unknown> | undefined);
  if (eth) found.add(eth);
  const next = [...found].sort();
  if (next.join() === hinted.join()) return;
  hinted = next;
  regroup();
}
export const hintedBrands = () => hinted;
export const subscribeDetected = (f: () => void) => { detSubs.add(f); return () => { detSubs.delete(f); }; };
export const getGroups = () => groupsCache;
const EMPTY_GROUPS: WalletGroup[] = [];
export const getGroupsServer = () => EMPTY_GROUPS;
export const detectedFor = (net: Network) => detected[net] ?? [];

// ── EVM: wagmi lives in React; the host registers these ──────────────────────────────────────
export interface EvmBridge {
  /** `instead`: the wallet connected so far is let go as soon as this one has said yes. */
  connect: (key: string, instead?: boolean) => Promise<Omit<Conn, "brand">>;
  disconnect: () => Promise<void>;
}
let evm: EvmBridge | null = null;
export function registerEvm(b: EvmBridge, list: DetectedWallet[]) {
  evm = b;
  setDetected("evm", list);
}

// ── Wallet Standard: Solana, Sui, Aptos ────────────────────────────────────────────────────
const STD_PREFIX = { solana: "solana:", sui: "sui:", aptos: "aptos:" } as const;
type StdNet = keyof typeof STD_PREFIX;
const std = new Map<string, Wallet>();
const has = (w: Wallet, f: string) => f in w.features;
function stdFits(net: StdNet, w: Wallet): boolean {
  if (!w.chains.some((c) => c.startsWith(STD_PREFIX[net]))) return false;
  // The same features the signing paths need: lib/sol/wallet.ts isSolanaSigner, dapp-kit's
  // DEFAULT_WALLET_FILTER, and the Aptos adapter's AIP-62 set.
  if (net === "solana") return has(w, "standard:connect") && has(w, "solana:signTransaction");
  if (net === "sui") return has(w, "standard:connect") && (has(w, "sui:signTransaction") || has(w, "sui:signTransactionBlock"));
  return has(w, "aptos:connect") && has(w, "aptos:account") && has(w, "aptos:signTransaction");
}
const stdId = (w: Wallet) => String((w as unknown as { id?: string }).id ?? w.name);

function refreshStd() {
  const all = getWallets().get();
  for (const net of ["solana", "sui", "aptos"] as StdNet[]) {
    const list: DetectedWallet[] = [];
    for (const w of all) {
      if (!stdFits(net, w)) continue;
      std.set(`${net}:${w.name}`, w);
      list.push({ net, key: w.name, name: w.name, icon: String(w.icon ?? "") });
    }
    setDetected(net, list);
  }
  const sn: DetectedWallet[] = walletsFor("starknet").map((f) => ({ net: "starknet", key: f.id, name: f.name, icon: f.icon, optIn: !!f.snap }));
  setDetected("starknet", sn);
}

type StdConnect = { connect: (i?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }> };
type StdEvents = { on: (e: "change", f: (p: { accounts?: readonly WalletAccount[] }) => void) => () => void };
type AptosResp<T> = { status: "Approved"; args: T } | { status: "Rejected" };
type AptosAcct = { address: { toString(): string } | string };

const watches = new Map<Network, () => void>();
function watchStd(net: StdNet, w: Wallet) {
  watches.get(net)?.();
  const ev = w.features["standard:events"] as StdEvents | undefined;
  const off = ev?.on?.("change", (p) => {
    if (!p.accounts) return;
    const cur = getHub().conns[net];
    if (!cur || cur.name !== w.name) return;
    const acc = p.accounts.find((a) => a.chains.some((c) => c.startsWith(STD_PREFIX[net]))) ?? (net === "aptos" ? p.accounts[0] : undefined);
    if (!acc) report(net, null);
    else if (acc.address !== cur.address && isAddressFor(net, normalizeAddress(net, acc.address))) report(net, { ...cur, address: normalizeAddress(net, acc.address) });
  });
  if (off) watches.set(net, off);
}

async function connectStd(net: StdNet, name: string, silent: boolean): Promise<Conn> {
  const w = std.get(`${net}:${name}`);
  if (!w) throw new Error(`${name} isn't available for ${net} in this browser.`);
  let address = "";
  if (net === "aptos") {
    const f = w.features as Record<string, unknown>;
    const aptosConnect = f["aptos:connect"] as { connect: (silent?: boolean) => Promise<AptosResp<AptosAcct>> };
    let acc: AptosAcct | null = null;
    if (silent) {
      // Already approved: aptos:account answers without a prompt; else AIP-62 connect(silent).
      try {
        const r = await (f["aptos:account"] as { account: () => Promise<AptosAcct | AptosResp<AptosAcct>> }).account();
        acc = r && typeof r === "object" && "status" in r ? (r.status === "Approved" ? r.args : null) : (r as AptosAcct);
      } catch { acc = null; }
      if (!acc?.address) {
        const r = await aptosConnect.connect(true);
        acc = r?.status === "Approved" ? r.args : null;
      }
    } else {
      const r = await aptosConnect.connect(false);
      if (r?.status !== "Approved") throw new Error("Request rejected in your wallet");
      acc = r.args;
    }
    address = normalizeAddress(net, String(acc?.address ?? ""));
  } else {
    const res = await (w.features["standard:connect"] as StdConnect).connect(silent ? { silent: true } : undefined);
    const accounts = res.accounts.length ? res.accounts : w.accounts;
    const acc = accounts.find((a) => a.chains.some((c) => c.startsWith(STD_PREFIX[net])));
    address = normalizeAddress(net, acc?.address ?? "");
  }
  if (!isAddressFor(net, address)) throw new Error(`${w.name} did not share a ${net === "sui" ? "Sui" : net === "aptos" ? "Aptos" : "Solana"} account.`);
  watchStd(net, w);
  writeLegacy(net, { name: w.name, id: stdId(w), address });
  return { brand: walletBrand(w.name), name: w.name, icon: String(w.icon ?? ""), address };
}

async function disconnectStd(net: StdNet, name: string) {
  watches.get(net)?.();
  watches.delete(net);
  writeLegacy(net, null);
  const w = std.get(`${net}:${name}`);
  const f = w?.features as Record<string, unknown> | undefined;
  try {
    if (net === "aptos") await (f?.["aptos:disconnect"] as { disconnect?: () => Promise<void> } | undefined)?.disconnect?.();
    // Solana/Sui share ONE wallet object across networks (Phantom): disconnecting Solana must not
    // drop its Sui connection, so standard:disconnect only runs when no other network uses it.
    else if (!NETWORKS.some((n) => n !== net && getHub().conns[n]?.name === name)) {
      await (f?.["standard:disconnect"] as { disconnect?: () => Promise<void> } | undefined)?.disconnect?.();
    }
  } catch { /* already gone */ }
}

// ── Starknet: the shared store in lib/client/starknetWallet.ts ─────────────────────────────
async function connectSn(key: string): Promise<Conn> {
  const fw = walletsFor("starknet").find((f: FoundWallet) => f.id === key);
  if (!fw) throw new Error("That Starknet wallet isn't available in this browser.");
  const c = await connectStarknet(fw);
  const address = "0x" + BigInt(c.address).toString(16).padStart(64, "0");
  return { brand: walletBrand(fw.name), name: fw.name, icon: fw.icon, address };
}

// ── NEAR: the same selector instance the NEAR pages use ────────────────────────────────────
/** The NEAR network the sheet connects: the live one the pages use, else mainnet. */
export const nearCfg = (): NearConfig => NEAR_LIVE.find((c) => c.mainnet) ?? NEAR_LIVE[0] ?? NEAR_CHAINS.find((c) => c.mainnet) ?? NEAR_CHAINS[0];
type Selector = Awaited<ReturnType<typeof import("@/lib/near/wallet").nearSelector>>;
let nearSel: Promise<Selector> | null = null;
let nearWatched = false;
function loadNear(): Promise<Selector> {
  nearSel ??= import("@/lib/near/wallet").then((m) => m.nearSelector(nearCfg())).then((sel) => {
    if (!nearWatched) {
      nearWatched = true;
      const apply = (st: ReturnType<Selector["store"]["getState"]>) => {
        setDetected("near", st.modules
          .filter((m) => m.metadata.available !== false && !m.metadata.deprecated)
          // Every module reports "available" with no extension installed (they fall back to a web
          // or install flow), so NEAR wallets list under "No install needed" unless the same brand
          // was found as an installed wallet on another network (Nightly, OKX…).
          .map((m) => ({ net: "near" as const, key: m.id, name: m.metadata.name, icon: m.metadata.iconUrl, web: true })));
        const active = st.accounts.find((a) => a.active) ?? st.accounts[0];
        const mod = st.modules.find((m) => m.id === st.selectedWalletId);
        if (active?.accountId && mod) report("near", { name: mod.metadata.name, icon: mod.metadata.iconUrl, address: active.accountId });
        else if (getHub().conns.near) report("near", null);
        if (active?.accountId || !getHub().remembered.near) doneRestoring("near");
      };
      apply(sel.store.getState());
      sel.store.observable.subscribe(apply);
    }
    return sel;
  });
  nearSel.catch(() => { nearSel = null; doneRestoring("near"); });
  return nearSel;
}
async function connectNear(id: string): Promise<Conn> {
  const sel = await loadNear();
  const w = await sel.wallet(id);
  await (w as unknown as { signIn: (p: object) => Promise<unknown> }).signIn({});
  const st = sel.store.getState();
  const active = st.accounts.find((a) => a.active) ?? st.accounts[0];
  const mod = st.modules.find((m) => m.id === id);
  if (!active?.accountId) throw new Error(`${mod?.metadata.name ?? "The wallet"} did not share a NEAR account.`);
  return { brand: walletBrand(mod?.metadata.name ?? id), name: mod?.metadata.name ?? id, icon: mod?.metadata.iconUrl ?? "", address: active.accountId };
}

// ── Stellar: the kit modules lib/stellar/wallet.ts drives ───────────────────────────────────
type StlModule = import("@/lib/stellar/wallet").StellarWalletModule;
const stl = new Map<string, StlModule>();
let stlLoad: Promise<void> | null = null;
let stlRefresh: (() => Promise<void>) | null = null;
function loadStellar(): Promise<void> {
  stlLoad ??= import("@/lib/stellar/wallet").then(async (m) => {
    const refresh = stlRefresh = async () => {
      const entries = await m.stellarWalletEntries();
      const list: DetectedWallet[] = [];
      for (const e of entries) {
        stl.set(e.module.productId, e.module);
        if (e.available) list.push({ net: "stellar", key: e.module.productId, name: e.module.productName, icon: e.module.productIcon });
      }
      setDetected("stellar", list);
    };
    await refresh();
    window.addEventListener(m.TEST_WALLET_EVENT, () => void refresh());
  });
  stlLoad.catch(() => { stlLoad = null; });
  return stlLoad;
}
async function connectStellar(id: string, silent: boolean): Promise<Conn> {
  await loadStellar();
  const mod = stl.get(id);
  if (!mod) throw new Error("That Stellar wallet isn't available in this browser.");
  const { address } = await mod.getAddress(silent ? { skipRequestAccess: true } : undefined);
  if (!isAddressFor("stellar", address)) throw new Error(`${mod.productName} did not share an account.`);
  writeLegacy("stellar", { name: mod.productName, id: mod.productId, address });
  return { brand: walletBrand(mod.productName), name: mod.productName, icon: mod.productIcon, address };
}

// ── Tron: the one TronLink adapter lib/tron/wallet.ts shares ───────────────────────────────
type TronAdapter = ReturnType<typeof import("@/lib/tron/wallet").tronLinkAdapter>;
let tronLoad: Promise<TronAdapter> | null = null;
let tronSync: (() => void) | null = null;
function loadTron(): Promise<TronAdapter> {
  tronLoad ??= import("@/lib/tron/wallet").then((m) => {
    const a = m.tronLinkAdapter();
    const sync = tronSync = () => {
      const rs = String(a.readyState);
      setDetected("tron", rs === "Found" ? [{ net: "tron", key: "tronlink", name: "TronLink", icon: String((a as unknown as { icon?: string }).icon ?? "") }] : []);
      const ad = a.address && isAddressFor("tron", a.address) ? a.address : "";
      if (ad) report("tron", { name: "TronLink", icon: String((a as unknown as { icon?: string }).icon ?? ""), address: ad });
      else if (getHub().conns.tron) report("tron", null);
    };
    sync();
    a.on("readyStateChanged", sync);
    a.on("connect", sync);
    a.on("accountsChanged", sync);
    a.on("disconnect", sync);
    return a;
  });
  tronLoad.catch(() => { tronLoad = null; });
  return tronLoad;
}
async function connectTron(): Promise<Conn> {
  const a = await loadTron();
  await a.connect();
  const ad = a.address ?? "";
  if (!isAddressFor("tron", ad)) throw new Error("TronLink did not share an account. Unlock it and try again.");
  return { brand: "tronlink", name: "TronLink", icon: String((a as unknown as { icon?: string }).icon ?? ""), address: ad };
}

// ── Discovery lifecycle ──────────────────────────────────────────────────────────────────
// Sources, in order of trust: EIP-6963 announcements (wagmi's multiInjectedProviderDiscovery,
// registered by WalletHost), Wallet Standard (Solana, Sui, Aptos, and Starknet wallets that
// register there), window.starknet_* (get-starknet convention), the injected globals in
// INJECTED_HINTS (window.phantom, okxwallet, bitkeep, tronLink…), then the SDK-only ecosystems:
// the NEAR wallet selector, Stellar Wallets Kit (Freighter answers over postMessage) and the
// TronLink adapter. Wallets inject late (after load, after unlock), so the sheet re-scans.
let started = false;
/** Light discovery, on every page: Wallet Standard + injected Starknet + hints (no SDK loads). */
export function startDiscovery() {
  if (started || typeof window === "undefined") return;
  started = true;
  refreshStd();
  scanInjected();
  onWalletsChange(refreshStd);
  window.addEventListener("eip6963:announceProvider", scanInjected);
  for (const ms of [600, 2000, 5000]) setTimeout(() => { refreshStd(); scanInjected(); }, ms);
}
/** Ask every source again: EIP-6963 wallets re-announce on request (wagmi's store hears it). */
export function rescan() {
  if (typeof window === "undefined") return;
  refreshStd();
  scanInjected();
  try { window.dispatchEvent(new Event("eip6963:requestProvider")); } catch { /* no window events */ }
  if (stlLoad) void stlLoad.then(() => stlRefresh?.()).catch(() => {});
  if (tronLoad) void tronLoad.then(() => tronSync?.()).catch(() => {});
}
/** The sheet opened: load the ecosystems whose wallets only their SDK can find, and keep
 *  re-scanning for a few seconds for wallets that inject late. */
export function discoverAll(): () => void {
  startDiscovery();
  rescan();
  // Only the networks this build offers (lib/walletChains.ts). Production lists none of NEAR / Stellar / Tron, yet every
  // sheet open downloaded and initialised all three SDKs on the main thread (elliptic + bn.js precomputation): ~80 ms of
  // the 200-430 ms it took the wallet sheet to open on a phone (2026-11-11).
  if (isWalletNetwork("near")) void loadNear().catch(() => {});
  if (isWalletNetwork("stellar")) void loadStellar().catch(() => {});
  if (isWalletNetwork("tron")) void loadTron().catch(() => {});
  const timers = [400, 1200, 2500, 5000].map((ms) => setTimeout(rescan, ms));
  const onFocus = () => rescan(); // back from unlocking the wallet / installing it
  window.addEventListener("focus", onFocus);
  return () => { timers.forEach(clearTimeout); window.removeEventListener("focus", onFocus); };
}

// ── Connect / disconnect ───────────────────────────────────────────────────────────────────
async function connectNet(net: Network, d: DetectedWallet, silent = false, instead = false): Promise<Conn> {
  switch (net) {
    case "evm": {
      if (!evm) throw new Error("EVM wallets are still loading.");
      const c = await evm.connect(d.key, instead);
      return { ...c, brand: walletBrand(c.name, d.rdns) };
    }
    case "solana": case "sui": case "aptos": return connectStd(net, d.key, silent);
    case "starknet": return connectSn(d.key);
    case "near": return connectNear(d.key);
    case "stellar": return connectStellar(d.key, silent);
    case "tron": return connectTron();
  }
}

export async function disconnectNet(net: Network): Promise<void> {
  const cur = getHub().conns[net];
  emitIntent(net, { type: "disconnect" });
  try {
    if (net === "evm") await evm?.disconnect();
    else if (net === "solana" || net === "sui" || net === "aptos") await disconnectStd(net, cur?.name ?? "");
    else if (net === "starknet") disconnectStarknet();
    else if (net === "near") { const sel = await loadNear(); const w = await sel.wallet(); await w.signOut(); }
    else if (net === "stellar") { writeLegacy("stellar", null); const m = [...stl.values()].find((x) => x.productName === cur?.name); await m?.disconnect?.(); }
    else if (net === "tron") { const a = await loadTron(); await a.disconnect(); }
  } catch { /* the wallet already let go */ }
  report(net, null);
}

/** Connect a Solana / Sui / Aptos wallet from a panel's own button (the cross-chain buy): the same connect as the
 *  sheet's, reported to the shared store, so the nav button, the wallet sheet and every panel show it, and ONE
 *  disconnect anywhere drops it everywhere (owner 2026-12-09: a disconnected Phantom still showed as connected). */
export async function connectStdWallet(net: StdNet, name: string): Promise<Conn> {
  startDiscovery();
  refreshStd();
  const cur = getHub().conns[net];
  if (cur && cur.name !== name) await disconnectNet(net);
  const c = await connectStd(net, name, false);
  report(net, c);
  emitIntent(net, { type: "connect", conn: { ...c, ...getHub().conns[net]! } });
  return c;
}

export async function disconnectAll(): Promise<void> {
  for (const n of NETWORKS) if (getHub().conns[n] || getHub().remembered[n]) await disconnectNet(n);
}

function errText(e: unknown): string {
  const raw = String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e ?? "");
  const line = raw.split("\n")[0].replace(/^(Error:\s*)+/, "").trim();
  return line.length > 160 ? line.slice(0, 150) + "…" : line || "The wallet did not answer.";
}

let running = false;
let flow = 0;
/** "Start over": a wallet that never answers leaves the connect waiting for ever. */
export function cancelConnect() {
  flow++;
  running = false;
  setProgress(null);
}
/**
 * Connect ONE network through one wallet: the user picked the wallet, then the network (or the
 * sheet was opened for that network). Exactly one approval prompt; nothing else is asked for.
 * Another network is a separate, explicit pick ("Connect another network").
 */
export async function connectOne(g: WalletGroup, net: Network): Promise<void> {
  if (running) return;
  if (!connectChoices(g, net).includes(net) || !g.entries[net]) return;
  running = true;
  const my = ++flow;
  const push = (state: StepState, error?: string) => { if (flow === my) setProgress({ brand: g.id, steps: { [net]: { state, ...(error ? { error } : {}) } } }); };
  push("connecting");
  try {
    const d = g.entries[net]!;
    // Switching this network to another wallet: let the old one go first. On INK Launcher only once the new one has said
    // yes: a no there (or a locked wallet) used to leave the visitor with none.
    const cur = getHub().conns[net];
    const other = !!cur && cur.brand !== g.id, askFirst = INKPAD_SITE && net === "evm";
    if (other && !askFirst) await disconnectNet(net);
    if (flow !== my) return;
    const c = await connectNet(net, d, false, other && askFirst);
    if (flow !== my) return;
    report(net, c);
    markJustConnected(net);
    emitIntent(net, { type: "connect", conn: { ...c, ...getHub().conns[net]! } });
    push("done");
    // Connected: close the sheet (it used to stay open, one more click for nothing).
    setTimeout(() => { if (flow === my) closeWalletSheet(); }, 600);
  } catch (e) {
    // In words, with the next step (connectFlow.ts): declined, a request already open in the wallet, locked, …
    const kind = classifyConnectError(e);
    push(kind === "declined" ? "skipped" : "failed", connectProblemText(kind, g.name, errText(e)));
  } finally {
    if (flow === my) running = false;
  }
}

// ── Reconnect on load, silently ──────────────────────────────────────────────────────────────
let restored = false;
/** One quiet reconnect per page load for every remembered network the wallet lets back in
 *  without a prompt. EVM (wagmi) and Starknet (its store) restore themselves; the host syncs them. */
export function restoreAll() {
  if (restored || typeof window === "undefined") return;
  restored = true;
  startDiscovery();
  watchStillConnected();
  const rem = getHub().remembered;
  // Networks outside the wallet allowlist (lib/walletChains.ts) are not reconnected; what they
  // remember is kept, so adding a chain back brings its session back too.
  const want = (n: Network) => (isWalletNetwork(n) ? rem[n]?.name || readLegacy(n) : "");
  const pending = NETWORKS.filter((n) => isWalletNetwork(n) && (n === "evm" || n === "starknet" ? !!rem[n] : !!want(n)));
  setRestoring(pending);
  // Nothing hangs in "restoring": whatever has not answered in 5 s shows as disconnected.
  setTimeout(() => setRestoring([]), 5000);

  for (const net of ["solana", "sui", "aptos"] as StdNet[]) {
    const name = want(net);
    if (!name) continue;
    let tries = 0;
    const attempt = () => {
      const w = [...std.entries()].find(([k, x]) => k.startsWith(net + ":") && (x.name === name || stdId(x) === name))?.[1];
      if (!w) { if (++tries < 6) setTimeout(attempt, 500); else doneRestoring(net); return; }
      connectStd(net, w.name, true).then((c) => report(net, c), () => doneRestoring(net));
    };
    attempt();
  }
  if (want("stellar")) {
    const id = want("stellar");
    loadStellar().then(() => {
      const m = stl.get(id) ?? [...stl.values()].find((x) => x.productName === id);
      // Only wallets that can answer without a popup (Freighter, the local test wallet).
      if (!m || !/freighter|test/i.test(m.productId)) return doneRestoring("stellar");
      return connectStellar(m.productId, true).then((c) => report("stellar", c));
    }).catch(() => doneRestoring("stellar"));
  }
  if (rem.near && isWalletNetwork("near")) void loadNear().catch(() => {});
  if (rem.tron && isWalletNetwork("tron")) void loadTron().then(() => doneRestoring("tron")).catch(() => doneRestoring("tron"));
}

// ── Still connected? (owner 2026-12-09: "shows wallet connected even when it's not") ───────────────────────────
// A wallet that was locked, or disconnected from inside its own popup, does not always tell the page. So when the
// tab comes back into view or the wallets sheet opens, each connected Solana / Sui wallet is asked again, silently
// (never a popup). Only a clear "no" from the wallet drops the connection: no answer in time, or a wallet object
// that is gone for a moment, changes nothing. A different account in the answer replaces the address shown.
let checkedAt = 0;
export const STILL_CONNECTED_EVERY_MS = 4_000;
export const STILL_CONNECTED_WAIT_MS = 3_000;
export function checkStillConnected(now = Date.now()): void {
  if (typeof window === "undefined" || now - checkedAt < STILL_CONNECTED_EVERY_MS) return;
  checkedAt = now;
  for (const net of ["solana", "sui"] as StdNet[]) {
    const cur = getHub().conns[net];
    if (!cur) continue;
    const w = std.get(`${net}:${cur.name}`);
    if (!w) continue;
    const ask = (w.features["standard:connect"] as StdConnect | undefined)?.connect;
    if (!ask) continue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ ok: false; timedOut: boolean }>((res) => { timer = setTimeout(() => res({ ok: false, timedOut: true }), STILL_CONNECTED_WAIT_MS); });
    const asked = Promise.resolve().then(() => ask({ silent: true })).then(
      (r) => {
        const acc = (r?.accounts ?? []).find((x) => x.chains.some((c) => c.startsWith(STD_PREFIX[net])));
        return { ok: true as const, address: acc ? normalizeAddress(net, acc.address) : "" };
      },
      () => ({ ok: false as const, timedOut: false }),
    );
    void Promise.race([asked, timeout]).then((answer) => {
      if (timer) clearTimeout(timer);
      const now2 = getHub().conns[net];
      if (!now2 || now2.name !== cur.name || now2.address !== cur.address) return; // changed meanwhile
      const v = stillConnectedVerdict(cur.address, answer);
      if (v === "drop") report(net, null);
      else if (v !== "keep" && isAddressFor(net, v.address)) report(net, { ...cur, address: v.address });
    });
  }
}
let watchingView = false;
/** Re-asks when the tab is shown again or gets focus (a wallet is locked or disconnected in its own window). */
export function watchStillConnected(): void {
  if (watchingView || typeof window === "undefined") return;
  watchingView = true;
  const go = () => { if (document.visibilityState === "visible") checkStillConnected(); };
  document.addEventListener("visibilitychange", go);
  window.addEventListener("focus", go);
}
