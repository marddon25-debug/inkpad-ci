"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { CHAINS, DEFAULT_CHAIN, getChain, type LaunchpadChain } from "@/lib/chains";
import { ARC_ONLY, ARC_KEY, ELYSIUM_KEY, isLaunchChain } from "@/lib/arcOnly";
import { crossSiteUrl, isElyspadHost } from "@/lib/site";
import { BASE_PATH } from "@/lib/basePath";

// ARC-ONLY: the app opens on Arc. A ?chain= link and setChain() still accept any chain, so a
// non-Arc /token or /terminal page opened directly keeps working - this only changes where the
// app lands with no chain named, and makes a stale non-Arc saved choice fall back to Arc.
const BASE_DEFAULT_CHAIN = ARC_ONLY && CHAINS.some((c) => c.key === ARC_KEY) ? ARC_KEY : DEFAULT_CHAIN;

interface ChainCtx {
  chain: string;
  cfg: LaunchpadChain;
  chains: LaunchpadChain[];
  setChain: (k: string) => void;
  /** A visitor's own pick (a chain switcher or picker): like setChain, but Elysium picked on UniPad's hosts opens
   *  elysium.unipad.club (its theme and logo) and Arc picked there opens unipad.club, on the same path. */
  pickChain: (k: string) => void;
}

const Ctx = createContext<ChainCtx>({ chain: DEFAULT_CHAIN, cfg: getChain(DEFAULT_CHAIN), chains: CHAINS, setChain: () => {}, pickChain: () => {} });

export const useChain = () => useContext(Ctx);

const noop = () => {};
/** A subtree that is always on ONE chain (ZKPad's pages are ZKsync Era's, whatever the visitor last picked elsewhere):
 *  every useChain() inside reads that chain, and nothing is saved, so leaving the subtree leaves the app's own choice
 *  untouched. A chain this build does not serve renders nothing: getChain() would fall back to the default chain, and
 *  a trade box must never act on a chain other than the one the page names. */
export function ChainScope({ chain, children }: { chain: string; children: React.ReactNode }) {
  const value = useMemo(() => ({ chain, cfg: getChain(chain), chains: CHAINS, setChain: noop, pickChain: noop }), [chain]);
  if (!CHAINS.some((c) => c.key === chain)) return null;
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}


/** Append the active chain to an API path. */
export function useApi() {
  const { chain } = useChain();
  return (path: string) => `${BASE_PATH}${path}${path.includes("?") ? "&" : "?"}chain=${chain}`;
}

export function ChainProvider({ children }: { children: React.ReactNode }) {
  const [chain, setChainState] = useState<string>(BASE_DEFAULT_CHAIN);

  useEffect(() => {
    // A link that names its chain (a shared "/create?chain=sui") opens on that chain and makes
    // it the saved choice; otherwise the visitor's last choice wins.
    let linked: string | null = null;
    try {
      linked = new URLSearchParams(window.location.search).get("chain");
      // A chain's own page (/chain/<key>) names its chain too. This effect runs AFTER the page's (parent effects run
      // last), so without this a saved Arc choice overrode /chain/elysium-mainnet and the page bounced to Arc.
      linked ??= /\/chain\/([^/?#]+)/.exec(window.location.pathname)?.[1] ?? null;
    } catch { /* no URL to read */ }
    if (linked && CHAINS.some((c) => c.key === linked)) {
      setChainState(linked);
      try { localStorage.setItem("ignite.chain", linked); } catch { /* The active selection still works in memory. */ }
      return;
    }
    try {
      const saved = localStorage.getItem("ignite.chain");
      // ARC-ONLY: ignore a saved non-Arc choice so the app does not land on a hidden chain.
      const savedCfg = saved ? CHAINS.find((c) => c.key === saved) : undefined;
      if (savedCfg && !(ARC_ONLY && !isLaunchChain(savedCfg))) setChainState(savedCfg.key);
      // ElysPad (elyspad.fun): Elysium is the home chain once its pad is live; a saved Elysium/Arc choice above wins
      else if (isElyspadHost(window.location.hostname) && isLaunchChain(CHAINS.find((c) => c.key === ELYSIUM_KEY))) setChainState(ELYSIUM_KEY);
    } catch { /* Keep the default when browser storage is unavailable. */ }
  }, []);

  // THE ACCENT IS THE BRAND'S, NOT THE ACTIVE CHAIN'S. This used to repaint the entire UI in
  // the current chain's colour, which meant a product branded UniPad rendered lime green
  // whenever Robinhood happened to be selected - the shell said UniPad and every button
  // disagreed. The chain is still obvious from its logo, its name in the switcher and its
  // status dot, all of which keep their own colour; what stops changing is the app's identity.
  // Values come from `:root` in globals.css (the brand tokens), so there is nothing to set.
  useEffect(() => {
    const root = document.documentElement;
    root.style.removeProperty("--acc-rgb");
    root.style.removeProperty("--acc2-rgb");
  }, [chain]);

  // Stable identity: pages call setChain from an effect (e.g. /chain/[key] adopts the
  // chain in its URL). An inline arrow would get a new identity on every provider render,
  // re-firing those effects and rewriting localStorage on each pass.
  const setChain = useCallback((k: string) => {
    if (!CHAINS.some((c) => c.key === k)) return;
    setChainState(k);
    try { localStorage.setItem("ignite.chain", k); } catch { /* The active selection still works in memory. */ }
  }, []);

  const pickChain = useCallback((k: string) => {
    try {
      const url = crossSiteUrl(k, window.location.hostname, window.location.pathname, window.location.search);
      if (url) { window.location.assign(url); return; }
    } catch { /* no location: stay */ }
    setChain(k);
  }, [setChain]);

  // Memoised so a provider re-render doesn't re-render EVERY useChain() consumer -
  // that is most of the app, including the token feed and the trade panel.
  const value = useMemo(() => ({ chain, cfg: getChain(chain), chains: CHAINS, setChain, pickChain }), [chain, setChain, pickChain]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
