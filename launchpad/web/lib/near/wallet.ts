"use client";
// NEAR wallets for the UniPad NEAR pages, through @near-wallet-selector v10: MyNearWallet, Meteor,
// HERE, Intear, Sender and Nightly (each listed only when its module loads), plus the dev-only
// test wallet (lib/near/testWallet.ts) on localhost. One selector per network, with its own
// namespaced storage so a mainnet session never shows up on testnet. Sign-in asks for no
// function-call key (every pad call carries a deposit, which such keys cannot sign anyway), and
// every transaction names its receiver explicitly. Browser only; loaded by ssr:false components.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { NearConfig } from "@/lib/chains";
import type { InjectedWallet, StorageService, WalletSelector } from "@near-wallet-selector/core";
import { explainNearError, outcomeFailure, type NearOutcomeLike, type NearTx } from "./padNear";
import { availableBalance, viewAccount } from "./rpc";
import { NEAR_TEST_WALLET_ID, nearTestWallet } from "./testWallet";

export interface NearWalletModule {
  id: string;
  name: string;
  iconUrl: string;
  available: boolean;
  type: string;
}

/** Wallets people can install when none of the listed ones fits. */
export const NEAR_WALLET_INSTALLS = [
  { name: "Meteor", url: "https://meteorwallet.app" },
  { name: "HERE", url: "https://www.herewallet.app" },
  { name: "Intear", url: "https://wallet.intear.tech" },
  { name: "MyNearWallet", url: "https://app.mynearwallet.com" },
  { name: "Sender", url: "https://sender.org" },
  { name: "Nightly", url: "https://nightly.app" },
];

function namespacedStorage(prefix: string): StorageService {
  const ls = () => { try { return window.localStorage; } catch { return null; } };
  return {
    getItem: async (k) => ls()?.getItem(`${prefix}:${k}`) ?? null,
    setItem: async (k, v) => { try { ls()?.setItem(`${prefix}:${k}`, v); } catch { /* storage off */ } },
    removeItem: async (k) => { try { ls()?.removeItem(`${prefix}:${k}`); } catch { /* storage off */ } },
  };
}

const selectors = new Map<string, Promise<WalletSelector>>();

/** The selector for `cfg`'s network (created once per page load). */
export function nearSelector(cfg: NearConfig): Promise<WalletSelector> {
  let p = selectors.get(cfg.key);
  if (!p) {
    p = (async () => {
      const [core, mnw, meteor, here, intear, sender, nightly] = await Promise.all([
        import("@near-wallet-selector/core"),
        import("@near-wallet-selector/my-near-wallet").catch(() => null),
        import("@near-wallet-selector/meteor-wallet").catch(() => null),
        import("@near-wallet-selector/here-wallet").catch(() => null),
        import("@near-wallet-selector/intear-wallet").catch(() => null),
        import("@near-wallet-selector/sender").catch(() => null),
        import("@near-wallet-selector/nightly").catch(() => null),
      ]);
      const modules = [
        meteor?.setupMeteorWallet(), here?.setupHereWallet(), intear?.setupIntearWallet(),
        mnw?.setupMyNearWallet(), sender?.setupSender(), nightly?.setupNightly(),
      ].filter((m): m is NonNullable<typeof m> => !!m);
      return core.setupWalletSelector({
        network: {
          networkId: cfg.network,
          nodeUrl: cfg.rpcUrls[0],
          helperUrl: cfg.mainnet ? "https://helper.mainnet.near.org" : "https://helper.testnet.near.org",
          explorerUrl: cfg.explorer,
          indexerUrl: cfg.mainnet ? "https://api.kitwallet.app" : "https://testnet-api.kitwallet.app",
        },
        fallbackRpcUrls: cfg.rpcUrls.slice(1),
        modules,
        storage: namespacedStorage(`pad-near:${cfg.key}`),
        allowMultipleSelectors: true,
        languageCode: "en",
      });
    })();
    p.catch(() => selectors.delete(cfg.key));
    selectors.set(cfg.key, p);
  }
  return p;
}

/** An account id that plainly belongs to the other network (named accounts only). */
export function accountOnOtherNetwork(cfg: Pick<NearConfig, "mainnet">, accountId: string): boolean {
  return cfg.mainnet ? accountId.endsWith(".testnet") : accountId.endsWith(".near");
}

export interface NearWalletState {
  ready: boolean;
  modules: NearWalletModule[];
  accountId: string | null;
  walletId: string | null;
  walletName: string | null;
  connecting: string | null;
  wrongNetwork: boolean;
  error: string | null;
  connect: (id: string) => Promise<void>;
  disconnect: () => Promise<void>;
  /** Signs and sends `tx` with the connected wallet; throws (with plain text) on any failure,
   *  including a receipt that failed inside a transaction that was accepted. */
  send: (tx: NearTx) => Promise<NearOutcomeLike>;
}

export function useNearWallet(cfg: NearConfig): NearWalletState {
  const test = useMemo(() => nearTestWallet(cfg), [cfg]);
  const [selector, setSelector] = useState<WalletSelector | null>(null);
  const [modules, setModules] = useState<NearWalletModule[]>([]);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [walletId, setWalletId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testOn, setTestOn] = useState(false);

  useEffect(() => {
    let live = true;
    let unsub: (() => void) | undefined;
    setSelector(null);
    nearSelector(cfg).then((s) => {
      if (!live) return;
      setSelector(s);
      const apply = (st: ReturnType<WalletSelector["store"]["getState"]>) => {
        setModules(st.modules.map((m) => ({
          id: m.id, name: m.metadata.name, iconUrl: m.metadata.iconUrl, available: m.metadata.available !== false && !m.metadata.deprecated, type: m.type,
        })));
        const active = st.accounts.find((a) => a.active) ?? st.accounts[0];
        setAccountId(active?.accountId ?? null);
        setWalletId(st.selectedWalletId);
      };
      apply(s.store.getState());
      const sub = s.store.observable.subscribe(apply);
      unsub = () => sub.unsubscribe();
    }, (e) => { if (live) setError(`Wallets could not load: ${explainNearError(e)}`); });
    return () => { live = false; unsub?.(); };
  }, [cfg]);

  const list = useMemo(() => {
    const out = modules.filter((m) => m.available);
    if (test) out.unshift({ id: NEAR_TEST_WALLET_ID, name: test.name, iconUrl: "", available: true, type: "test" });
    return out;
  }, [modules, test]);

  const connect = useCallback(async (id: string) => {
    setError(null);
    if (id === NEAR_TEST_WALLET_ID) {
      if (!test) throw new Error("The test wallet is not available here.");
      setTestOn(true);
      return;
    }
    if (!selector) throw new Error("Wallets are still loading.");
    setConnecting(id);
    try {
      setTestOn(false);
      // Every module listed here is an injected (extension / popup) wallet.
      const w = await selector.wallet<InjectedWallet>(id);
      await w.signIn({});
    } catch (e) {
      const msg = explainNearError(e);
      setError(msg);
      throw new Error(msg);
    } finally {
      setConnecting(null);
    }
  }, [selector, test]);

  const disconnect = useCallback(async () => {
    if (testOn) { setTestOn(false); return; }
    if (!selector) return;
    try {
      const w = await selector.wallet();
      await w.signOut();
    } catch { /* already signed out */ }
  }, [selector, testOn]);

  const effectiveAccount = testOn && test ? test.accountId : accountId;
  const effectiveWallet = testOn && test ? NEAR_TEST_WALLET_ID : walletId;

  const send = useCallback(async (tx: NearTx): Promise<NearOutcomeLike> => {
    let outcome: NearOutcomeLike | void;
    if (testOn && test) {
      outcome = await test.signAndSend(tx);
    } else {
      if (!selector || !accountId) throw new Error("Connect a NEAR wallet first.");
      const { actionCreators } = await import("@near-wallet-selector/core");
      const w = await selector.wallet();
      outcome = (await w.signAndSendTransaction({
        signerId: accountId,
        receiverId: tx.receiverId,
        actions: tx.actions.map((a) => (a.kind === "transfer" ? actionCreators.transfer(a.deposit) : actionCreators.functionCall(a.methodName, a.args, a.gas, a.deposit))),
      })) as NearOutcomeLike | void;
    }
    if (!outcome) throw new Error("The wallet sent the transaction but returned no result; refresh in a few seconds to see it.");
    const failed = outcomeFailure(outcome);
    if (failed) throw new Error(failed);
    return outcome;
  }, [selector, accountId, testOn, test]);

  const name = effectiveWallet === NEAR_TEST_WALLET_ID ? test?.name ?? null : modules.find((m) => m.id === effectiveWallet)?.name ?? null;
  return {
    ready: !!selector || !!test,
    modules: list,
    accountId: effectiveAccount,
    walletId: effectiveWallet,
    walletName: name,
    connecting,
    wrongNetwork: !!effectiveAccount && accountOnOtherNetwork(cfg, effectiveAccount),
    error,
    connect,
    disconnect,
    send,
  };
}

/** Spendable NEAR of `accountId` (balance minus what its storage pins), re-read on `tick`. */
export function useNearBalance(cfg: NearConfig, accountId: string | null, tick: number): bigint | null {
  const [bal, setBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!accountId) { setBal(null); return; }
    let live = true;
    viewAccount(cfg.rpcUrls, accountId).then((a) => { if (live) setBal(availableBalance(a)); }, () => { if (live) setBal(null); });
    return () => { live = false; };
  }, [cfg, accountId, tick]);
  return bal;
}
