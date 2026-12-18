"use client";
// TronLink through @tronweb3/tronwallet-adapter-tronlink (only the TronLink adapter: the
// umbrella package would pull in ~25 wallets incl. WalletConnect). The wallet is asked only to
// SIGN a transaction this app built and checked (lib/tron/tx.ts); the app broadcasts it itself,
// after checking the signature recovers to the connected account. Loaded only by the Tron
// components (dynamic, ssr:false).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TronLinkAdapter } from "@tronweb3/tronwallet-adapter-tronlink";
import type { TronConfig } from "./deployments";
import { isTronAddress } from "./address";
import type { TronTx } from "./tx";

export const TRONLINK_URL = "https://www.tronlink.org/";

export interface TronWalletState {
  /** TronLink detected in this browser (null = still checking). */
  found: boolean | null;
  address: string | null;
  /** chainId as TronLink reports it ("0xcd8690dc"), or null when unknown. */
  chainId: string | null;
  wrongNetwork: boolean;
  connecting: boolean;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  switchNetwork: () => Promise<void>;
  /** Freeze the signer; `check()` throws if the account or network changed since. */
  capture: () => { address: string; sign: (tx: TronTx) => Promise<TronTx>; check: () => void };
}

let shared: TronLinkAdapter | null = null;
/** The one TronLink adapter of the page: the shared connect sheet connects through it, and every
 *  useTronWallet hears its connect/account events, so both always agree. */
export const tronLinkAdapter = (): TronLinkAdapter => adapter();
function adapter(): TronLinkAdapter {
  if (!shared) shared = new TronLinkAdapter({ openUrlWhenWalletNotFound: false, checkTimeout: 3000, dappName: "UniPad" });
  return shared;
}

export function useTronWallet(cfg: TronConfig): TronWalletState {
  const a = useMemo(() => adapter(), []);
  const [found, setFound] = useState<boolean | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const gen = useRef(0);
  const latest = useRef<{ address: string | null; chainId: string | null }>({ address: null, chainId: null });

  const readNetwork = useCallback(async () => {
    try {
      const n = await a.network();
      setChainId(n.chainId ? n.chainId.toLowerCase() : null);
    } catch {
      setChainId(null);
    }
  }, [a]);

  useEffect(() => {
    const sync = () => {
      const rs = String(a.readyState);
      setFound(rs === "Found" ? true : rs === "NotFound" ? false : null);
      const ad = a.address && isTronAddress(a.address) ? a.address : null;
      setAddress(ad);
    };
    sync();
    const onConnect = () => { gen.current++; sync(); void readNetwork(); };
    const onAccounts = () => { gen.current++; sync(); };
    const onChain = (d: { chainId: string }) => { gen.current++; setChainId(d?.chainId ? d.chainId.toLowerCase() : null); };
    const onDisconnect = () => { gen.current++; setAddress(null); setChainId(null); };
    a.on("readyStateChanged", sync);
    a.on("stateChanged", sync);
    a.on("connect", onConnect);
    a.on("accountsChanged", onAccounts);
    a.on("chainChanged", onChain);
    a.on("disconnect", onDisconnect);
    if (a.connected) void readNetwork();
    return () => {
      a.off("readyStateChanged", sync);
      a.off("stateChanged", sync);
      a.off("connect", onConnect);
      a.off("accountsChanged", onAccounts);
      a.off("chainChanged", onChain);
      a.off("disconnect", onDisconnect);
    };
  }, [a, readNetwork]);

  useEffect(() => { latest.current = { address, chainId }; }, [address, chainId]);

  const connect = useCallback(async () => {
    setConnecting(true);
    try {
      await a.connect();
      const ad = a.address && isTronAddress(a.address) ? a.address : null;
      if (!ad) throw new Error("TronLink did not share an account. Unlock it and try again.");
      setAddress(ad);
      await readNetwork();
    } finally {
      setConnecting(false);
    }
  }, [a, readNetwork]);

  const disconnect = useCallback(async () => {
    gen.current++;
    setAddress(null);
    setChainId(null);
    await a.disconnect().catch(() => {});
  }, [a]);

  const switchNetwork = useCallback(async () => {
    await a.switchChain(cfg.chainIdHex);
    await readNetwork();
  }, [a, cfg.chainIdHex, readNetwork]);

  const want = cfg.chainIdHex.toLowerCase();
  const wrongNetwork = !!address && chainId !== null && chainId !== want;

  const capture = useCallback(() => {
    const { address: at, chainId: ch } = latest.current;
    if (!at) throw new Error("Connect TronLink first.");
    if (ch !== want) throw new Error(`TronLink is not on ${cfg.label}. Switch its network and try again.`);
    const g = gen.current;
    const check = () => {
      if (gen.current !== g || latest.current.address !== at || latest.current.chainId !== want) {
        throw new Error("Your TronLink account or network changed. Nothing was sent; review and try again.");
      }
    };
    return {
      address: at,
      check,
      sign: async (tx: TronTx) => {
        check();
        const signed = (await a.signTransaction(tx as never)) as unknown as TronTx;
        check();
        return signed;
      },
    };
  }, [a, want, cfg.label]);

  return { found, address, chainId, wrongNetwork, connecting, connect, disconnect, switchNetwork, capture };
}
