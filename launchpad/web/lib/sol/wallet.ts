"use client";
// Solana wallets through the Wallet Standard: Phantom, Solflare, Backpack (and any other wallet
// that registers itself) are discovered with @wallet-standard/app, connected with
// `standard:connect`, and asked only to SIGN (`solana:signTransaction`) a transaction this app
// built, simulated and will send itself. The signed bytes must carry exactly our message
// (assertWalletSigned), so a wallet cannot swap in another transaction. Loaded only by the
// Solana components (dynamic, ssr:false), never on EVM or Move pages.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import { address, type Address, type Instruction, type Transaction } from "@solana/kit";
import {
  addKeyPairSignatures, assertWalletSigned, compileTx, sendAndConfirm, SolTxError, txWireBytes,
  type Executed, type Lifetime, type SolRpc,
} from "./padSol";
import { onIntent, report } from "@/lib/client/wallets/hub";

type ConnectFeature = { "standard:connect": { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }> } };
type DisconnectFeature = { "standard:disconnect": { disconnect(): Promise<void> } };
type EventsFeature = { "standard:events": { on(event: "change", listener: (p: { accounts?: readonly WalletAccount[] }) => void): () => void } };

export const SOLANA_WALLET_INSTALLS = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
  { name: "Backpack", url: "https://backpack.app/download" },
];

const LAST_WALLET_KEY = "pad:sol:wallet:v1";

/** A wallet this app can use: it connects and signs Solana transactions. */
export function isSolanaSigner(w: Wallet): boolean {
  return "standard:connect" in w.features && SolanaSignTransaction in w.features && w.chains.some((c) => c.startsWith("solana:"));
}

export interface SolanaWalletState {
  wallets: Wallet[];
  wallet: Wallet | null;
  account: WalletAccount | null;
  /** The connected account as a Solana address. */
  address: Address | null;
  /** The account does not list this app's chain (e.g. a wallet set to mainnet only). */
  wrongNetwork: boolean;
  connecting: string | null;
  connect: (w: Wallet) => Promise<void>;
  disconnect: () => Promise<void>;
  /** Freeze the signer; `check()` throws if the wallet or account changed since. */
  capture: () => { wallet: Wallet; account: WalletAccount; address: Address; check: () => void };
}

export function useSolanaWallet(walletChain: string): SolanaWalletState {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [account, setAccount] = useState<WalletAccount | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const gen = useRef(0);
  const latest = useRef<{ wallet: Wallet | null; account: WalletAccount | null }>({ wallet: null, account: null });

  useEffect(() => {
    const api = getWallets();
    const refresh = () => setWallets(api.get().filter(isSolanaSigner));
    refresh();
    const offs = [api.on("register", refresh), api.on("unregister", refresh)];
    return () => offs.forEach((f) => f());
  }, []);

  useEffect(() => {
    latest.current = { wallet, account };
    gen.current++;
    if (!wallet || !("standard:events" in wallet.features)) return;
    const off = (wallet.features as unknown as EventsFeature)["standard:events"].on("change", (p) => {
      gen.current++;
      if (p.accounts) {
        const next = p.accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? null;
        setAccount(next);
        if (!next) setWallet(null);
      }
    });
    // A counter, not a DOM ref: bumping it on cleanup is the point (any signer captured before
    // this wallet/account changed must fail its check()).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { gen.current++; off(); };
  }, [wallet, account]);

  const connect = useCallback(async (w: Wallet, silent = false) => {
    setConnecting(w.name);
    try {
      const { accounts } = await (w.features as unknown as ConnectFeature)["standard:connect"].connect(silent ? { silent: true } : undefined);
      const acc = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0] ?? null;
      if (!acc) { if (!silent) throw new Error(`${w.name} did not share an account.`); return; }
      setWallet(w);
      setAccount(acc);
      try { localStorage.setItem(LAST_WALLET_KEY, w.name); } catch { /* storage off */ }
      report("solana", { name: w.name, icon: String(w.icon ?? ""), address: acc.address });
    } finally {
      setConnecting(null);
    }
  }, []);

  // Reconnect silently to the wallet used last time, once it registers.
  const tried = useRef(false);
  useEffect(() => {
    if (tried.current || wallet) return;
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_WALLET_KEY); } catch { /* storage off */ }
    const w = last ? wallets.find((x) => x.name === last) : undefined;
    if (!w) return;
    tried.current = true;
    connect(w, true).catch(() => {});
  }, [wallets, wallet, connect]);

  const disconnect = useCallback(async () => {
    const w = latest.current.wallet;
    setWallet(null);
    setAccount(null);
    try { localStorage.removeItem(LAST_WALLET_KEY); } catch { /* storage off */ }
    report("solana", null);
    if (w && "standard:disconnect" in w.features) await (w.features as unknown as DisconnectFeature)["standard:disconnect"].disconnect().catch(() => {});
  }, []);

  // The shared connect sheet (lib/client/wallets/hub.ts) connected or disconnected Solana: follow
  // it. The sheet connected this SAME Wallet Standard object, so its account list already holds
  // the account and adopting it needs no second prompt; a wallet that does not list it yet gets
  // one silent connect. Nothing here signs.
  useEffect(() => onIntent("solana", (i) => {
    if (i.type === "disconnect") { if (latest.current.wallet) void disconnect(); return; }
    const w = wallets.find((x) => x.name === i.conn.name);
    if (!w) return;
    const acc = w.accounts.find((a) => a.address === i.conn.address && a.chains.some((c) => c.startsWith("solana:")));
    if (acc) { setWallet(w); setAccount(acc); }
    else connect(w, true).catch(() => {});
  }), [wallets, connect, disconnect]);

  const addr = useMemo(() => { try { return account ? address(account.address) : null; } catch { return null; } }, [account]);
  const local = walletChain === "solana:localnet";
  const wrongNetwork = !!account && !local && account.chains.length > 0 && !account.chains.includes(walletChain as `${string}:${string}`);

  const capture = useCallback(() => {
    const { wallet: w, account: a } = latest.current;
    if (!w || !a) throw new Error("Connect a Solana wallet first.");
    const g = gen.current;
    const at = address(a.address);
    return {
      wallet: w, account: a, address: at,
      check: () => {
        const now = latest.current;
        if (gen.current !== g || now.wallet !== w || now.account?.address !== a.address) {
          throw new Error("Your Solana wallet or account changed. Nothing was sent; review and try again.");
        }
      },
    };
  }, []);

  return { wallets, wallet, account, address: addr, wrongNetwork, connecting, connect: (w) => connect(w, false), disconnect, capture };
}

/** Ask the wallet to sign one or more transactions in ONE prompt; returns the wallet-signed
 *  transactions, each checked to carry exactly the message we built. */
export async function walletSign(signer: ReturnType<SolanaWalletState["capture"]>, walletChain: string, txs: Transaction[]): Promise<Transaction[]> {
  const feature = (signer.wallet.features as unknown as SolanaSignTransactionFeature)[SolanaSignTransaction];
  if (!feature) throw new Error(`${signer.wallet.name} cannot sign Solana transactions.`);
  if (!feature.supportedTransactionVersions.includes("legacy")) throw new Error(`${signer.wallet.name} does not sign legacy transactions.`);
  const chain = signer.account.chains.includes(walletChain as `${string}:${string}`) ? (walletChain as `${string}:${string}`) : undefined;
  signer.check();
  const out = await feature.signTransaction(...txs.map((tx) => ({ account: signer.account, transaction: txWireBytes(tx), ...(chain ? { chain } : {}) })));
  signer.check();
  if (out.length !== txs.length) throw new Error("The wallet returned a different number of transactions. Nothing was sent.");
  return txs.map((tx, i) => assertWalletSigned(tx, out[i].signedTransaction, signer.address));
}

export interface PreparedTx { tx: Transaction; lifetime: Lifetime; unitsConsumed: number | null }

/** Compile with a fresh blockhash and SIMULATE: a transaction the chain would refuse stops
 *  here, with the program's reason, before any wallet prompt. `simulate: false` is only for a
 *  transaction that depends on an earlier one in the same batch (an allowlist append needs the
 *  init to have landed); the RPC's preflight still simulates it when it is sent, after the
 *  earlier one is confirmed. */
export async function prepareTx(rpc: SolRpc, programId: Address, feePayer: Address, instructions: Instruction[], opts: { simulate?: boolean; lifetime?: Lifetime } = {}): Promise<PreparedTx> {
  const lifetime = opts.lifetime ?? await rpc.getLatestBlockhash();
  const tx = compileTx(feePayer, instructions, lifetime);
  if (opts.simulate === false) return { tx, lifetime, unitsConsumed: null };
  const sim = await rpc.simulate(tx);
  if (sim.err) throw new SolTxError(sim.err, sim.logs, programId);
  return { tx, lifetime, unitsConsumed: sim.unitsConsumed };
}

/** Wallet-sign prepared transactions (one prompt), add any extra keypair signatures (the new
 *  mint), then send them IN ORDER, each confirmed before the next. */
export async function signAndSendAll(p: {
  rpc: SolRpc; programId: Address; walletChain: string; signer: ReturnType<SolanaWalletState["capture"]>;
  prepared: PreparedTx[]; extraSigners?: (CryptoKeyPair[] | undefined)[];
  onSent?: (i: number, sig: string) => void; onDone?: (i: number, ex: Executed) => void;
}): Promise<Executed[]> {
  const signed = await walletSign(p.signer, p.walletChain, p.prepared.map((x) => x.tx));
  const done: Executed[] = [];
  for (let i = 0; i < signed.length; i++) {
    const extra = p.extraSigners?.[i];
    const tx = extra && extra.length ? await addKeyPairSignatures(signed[i], extra) : signed[i];
    const ex = await sendAndConfirm(p.rpc, tx, p.prepared[i].lifetime, p.programId, { onSent: (s) => p.onSent?.(i, s) });
    done.push(ex);
    p.onDone?.(i, ex);
  }
  return done;
}
