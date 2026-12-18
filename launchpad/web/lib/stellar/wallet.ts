"use client";
// Stellar wallets through the Stellar Wallets Kit's modules (Freighter, xBull, Lobstr, Albedo,
// Hana, Rabet), driven directly - no kit modal - so the connect list matches the rest of the
// app. A wallet is asked only to SIGN a transaction this app built, simulated and will send
// itself. Before asking, a wallet that reports its network must be on the chain's passphrase;
// after, the signed envelope must hash to exactly what was built FOR THIS NETWORK and carry a
// valid signature by the connected account (so a wallet set to another network cannot slip a
// signature through). Loaded only by the Stellar components (dynamic, ssr:false).
import { useCallback, useEffect, useRef, useState } from "react";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import type { StellarConfig } from "@/lib/chains";
import type { PreparedStellarTx } from "./pad";
import { onIntent, report } from "@/lib/client/wallets/hub";

/** The subset of a Stellar Wallets Kit ModuleInterface this app uses. */
export interface StellarWalletModule {
  productId: string;
  productName: string;
  productIcon: string;
  productUrl: string;
  isAvailable(): Promise<boolean>;
  getAddress(params?: { skipRequestAccess?: boolean }): Promise<{ address: string }>;
  getNetwork?(): Promise<{ network: string; networkPassphrase: string }>;
  signTransaction(xdr: string, opts?: { networkPassphrase?: string; address?: string }): Promise<{ signedTxXdr: string; signerAddress?: string }>;
  disconnect?(): Promise<void>;
}

export interface StellarWalletEntry { module: StellarWalletModule; available: boolean }

const LAST_WALLET_KEY = "pad:stl:wallet:v1";
/** Wallets that can answer getAddress without a popup once the site is allowed. */
const SILENT_OK = new Set(["freighter"]);

// A throwaway test wallet may register itself on a LOCAL dev page only (the browser e2e); a
// deployed page never looks at it.
const TEST_REGISTRY = "__padStellarTestWallets";
export const TEST_WALLET_EVENT = "pad:stellar-wallets";
function localDevPage(): boolean {
  if (typeof location === "undefined") return false;
  const h = location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h.endsWith(".localhost") || h.endsWith(".test");
}
function testWallets(): StellarWalletModule[] {
  if (!localDevPage()) return [];
  const list = (globalThis as Record<string, unknown>)[TEST_REGISTRY];
  return Array.isArray(list) ? (list as StellarWalletModule[]) : [];
}

let modulesPromise: Promise<StellarWalletModule[]> | null = null;
async function kitModules(): Promise<StellarWalletModule[]> {
  modulesPromise ??= (async () => {
    const loads = [
      import("@creit.tech/stellar-wallets-kit/modules/freighter").then((m) => new m.FreighterModule()),
      import("@creit.tech/stellar-wallets-kit/modules/xbull").then((m) => new m.xBullModule()),
      import("@creit.tech/stellar-wallets-kit/modules/lobstr").then((m) => new m.LobstrModule()),
      import("@creit.tech/stellar-wallets-kit/modules/albedo").then((m) => new m.AlbedoModule()),
      import("@creit.tech/stellar-wallets-kit/modules/hana").then((m) => new m.HanaModule()),
      import("@creit.tech/stellar-wallets-kit/modules/rabet").then((m) => new m.RabetModule()),
    ];
    const got = await Promise.allSettled(loads);
    return got.flatMap((r) => (r.status === "fulfilled" ? [r.value as unknown as StellarWalletModule] : []));
  })();
  return modulesPromise;
}

async function availability(m: StellarWalletModule): Promise<boolean> {
  try {
    return await Promise.race([m.isAvailable(), new Promise<boolean>((r) => setTimeout(() => r(false), 1500))]);
  } catch {
    return false;
  }
}

/** Every Stellar wallet module this app drives (a local test wallet first), with availability.
 *  The same module instances the page hooks use, so the shared sheet connects the same objects. */
export async function stellarWalletEntries(): Promise<StellarWalletEntry[]> {
  const mods = [...testWallets(), ...(await kitModules())];
  return Promise.all(mods.map(async (module) => ({ module, available: await availability(module) })));
}

export interface StellarWalletState {
  wallets: StellarWalletEntry[];
  wallet: StellarWalletModule | null;
  address: string | null;
  connecting: string | null;
  /** The wallet reports a different network than this chain's (null = matches or unknown). */
  networkMismatch: string | null;
  connect: (m: StellarWalletModule) => Promise<void>;
  disconnect: () => Promise<void>;
  /** Freeze the signer; `check()` throws if the wallet or account changed since. */
  capture: () => { wallet: StellarWalletModule; address: string; check: () => void };
}

export function useStellarWallet(cfg: StellarConfig): StellarWalletState {
  const [wallets, setWallets] = useState<StellarWalletEntry[]>([]);
  const [wallet, setWallet] = useState<StellarWalletModule | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [networkMismatch, setMismatch] = useState<string | null>(null);
  const latest = useRef<{ wallet: StellarWalletModule | null; address: string | null; gen: number }>({ wallet: null, address: null, gen: 0 });

  useEffect(() => {
    let live = true;
    const refresh = async () => {
      const mods = [...testWallets(), ...(await kitModules())];
      const entries = await Promise.all(mods.map(async (module) => ({ module, available: await availability(module) })));
      if (live) setWallets(entries);
    };
    void refresh();
    window.addEventListener(TEST_WALLET_EVENT, refresh);
    return () => { live = false; window.removeEventListener(TEST_WALLET_EVENT, refresh); };
  }, []);

  useEffect(() => {
    latest.current = { wallet, address, gen: latest.current.gen + 1 };
  }, [wallet, address]);

  const checkNetwork = useCallback(async (m: StellarWalletModule) => {
    if (!m.getNetwork) { setMismatch(null); return null; }
    try {
      const n = await m.getNetwork();
      const bad = n.networkPassphrase && n.networkPassphrase !== cfg.passphrase ? (n.network || n.networkPassphrase) : null;
      setMismatch(bad);
      return bad;
    } catch {
      setMismatch(null);
      return null;
    }
  }, [cfg.passphrase]);

  const connect = useCallback(async (m: StellarWalletModule, silent = false) => {
    setConnecting(m.productName);
    try {
      const { address: a } = await m.getAddress(silent ? { skipRequestAccess: true } : undefined);
      if (!Keypair.fromPublicKey(a)) throw new Error(`${m.productName} did not share an account.`);
      setWallet(m);
      setAddress(a);
      await checkNetwork(m);
      try { localStorage.setItem(LAST_WALLET_KEY, m.productId); } catch { /* storage off */ }
      report("stellar", { name: m.productName, icon: m.productIcon, address: a });
    } catch (e) {
      if (!silent) throw new Error(wrapWalletError(m, e));
    } finally {
      setConnecting(null);
    }
  }, [checkNetwork]);

  // Reconnect without a popup to the wallet used last time, where the wallet allows it.
  // (Once per wallet: a wallet that registers late, like the local test wallet, still gets its try.)
  const tried = useRef(new Set<string>());
  useEffect(() => {
    if (wallet || !wallets.length) return;
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_WALLET_KEY); } catch { /* storage off */ }
    const hit = wallets.find((w) => w.module.productId === last && w.available);
    if (!hit || tried.current.has(hit.module.productId)) return;
    tried.current.add(hit.module.productId);
    if (SILENT_OK.has(hit.module.productId) || testWallets().includes(hit.module)) void connect(hit.module, true);
  }, [wallets, wallet, connect]);

  // Wallets can switch network under us: re-check now and then while connected.
  useEffect(() => {
    if (!wallet) return;
    const t = setInterval(() => void checkNetwork(wallet), 10_000);
    return () => clearInterval(t);
  }, [wallet, checkNetwork]);

  const disconnect = useCallback(async () => {
    const w = latest.current.wallet;
    setWallet(null);
    setAddress(null);
    setMismatch(null);
    try { localStorage.removeItem(LAST_WALLET_KEY); } catch { /* storage off */ }
    report("stellar", null);
    if (w?.disconnect) await w.disconnect().catch(() => {});
  }, []);

  // The shared connect sheet (lib/client/wallets/hub.ts) connected or disconnected Stellar: follow
  // it. The sheet asked this same module instance for the address, so it is adopted as-is (no
  // second prompt); the network check runs exactly as after a connect here. Nothing here signs.
  useEffect(() => onIntent("stellar", (i) => {
    if (i.type === "disconnect") { if (latest.current.wallet) void disconnect(); return; }
    const hit = wallets.find((x) => x.module.productName === i.conn.name);
    if (!hit) return;
    try { if (!Keypair.fromPublicKey(i.conn.address)) return; } catch { return; }
    setWallet(hit.module);
    setAddress(i.conn.address);
    void checkNetwork(hit.module);
  }), [wallets, disconnect, checkNetwork]);

  const capture = useCallback(() => {
    const { wallet: w, address: a, gen } = latest.current;
    if (!w || !a) throw new Error("Connect a Stellar wallet first.");
    return {
      wallet: w, address: a,
      check: () => {
        const now = latest.current;
        if (now.gen !== gen || now.wallet !== w || now.address !== a) throw new Error("Your Stellar wallet or account changed. Nothing was sent; review and try again.");
      },
    };
  }, []);

  return { wallets, wallet, address, connecting, networkMismatch, connect: (m) => connect(m, false), disconnect, capture };
}

function wrapWalletError(m: StellarWalletModule, e: unknown): string {
  const msg = typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e);
  if (/reject|declin|denied|cancel/i.test(msg)) return "You declined in your wallet. Nothing was sent.";
  return `${m.productName}: ${msg || "the wallet did not answer"}`;
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/**
 * Check a wallet-signed envelope: same transaction (hash under THIS chain's passphrase) and a
 * valid signature by `address` over that hash. Returns the signed XDR to send.
 */
export function verifySignedEnvelope(signedXdr: string, prepared: Pick<PreparedStellarTx, "hash">, passphrase: string, address: string): string {
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(signedXdr, passphrase);
  } catch {
    throw new Error("The wallet returned something that is not a Stellar transaction. Nothing was sent.");
  }
  if ("innerTransaction" in tx) throw new Error("The wallet wrapped the transaction in a fee bump. Nothing was sent.");
  const h = tx.hash();
  if (hex(h) !== prepared.hash) throw new Error("The wallet changed the transaction before signing. Nothing was sent.");
  const kp = Keypair.fromPublicKey(address);
  const ok = tx.signatures.some((s) => {
    const sig = s as unknown as { signature: unknown };
    const v = typeof sig.signature === "function" ? (sig.signature as () => unknown)() : sig.signature;
    const raw = v instanceof Uint8Array ? v : (v as { value?: Uint8Array } | null)?.value;
    try { return !!raw && kp.verify(h as never, raw as never); } catch { return false; }
  });
  if (!ok) throw new Error("The wallet's signature is not valid for this network and account (is it set to another network?). Nothing was sent.");
  return signedXdr;
}

/** Ask the wallet to sign one prepared transaction; refuses a wallet on another network. */
export async function walletSign(signer: ReturnType<StellarWalletState["capture"]>, cfg: StellarConfig, prepared: PreparedStellarTx): Promise<string> {
  if (prepared.network !== cfg.passphrase) throw new Error("This transaction was built for another network. Nothing was sent.");
  if (prepared.source !== signer.address) throw new Error("This transaction was built for another account. Nothing was sent.");
  signer.check();
  if (signer.wallet.getNetwork) {
    let n: { network: string; networkPassphrase: string } | null = null;
    try { n = await signer.wallet.getNetwork(); } catch { n = null; }
    if (n?.networkPassphrase && n.networkPassphrase !== cfg.passphrase) {
      throw new Error(`${signer.wallet.productName} is set to ${n.network || "another network"}. Switch it to ${cfg.label} and try again. Nothing was sent.`);
    }
  }
  let out: { signedTxXdr: string };
  try {
    out = await signer.wallet.signTransaction(prepared.xdr, { networkPassphrase: cfg.passphrase, address: signer.address });
  } catch (e) {
    throw new Error(wrapWalletError(signer.wallet, e));
  }
  signer.check();
  return verifySignedEnvelope(out.signedTxXdr, prepared, cfg.passphrase, signer.address);
}
