"use client";
// The Solana wallet a panel pays or signs with IS the shared store's Solana connection (lib/client/wallets/hub.ts).
// Connected from a panel's own button, the nav button and the wallet sheet show it; disconnected anywhere (the sheet,
// the nav, or inside Phantom: disconnect or account switch, which the hub's watcher reports), every panel loses it in
// the same render. Panels keep no private copy (owner 2026-12-09: "when i disconnect it, it is still shown as
// connected"). A connect is ONLY a connect (owner 2026-12-10): the Sign In With Solana prompt that also signed the
// STARKPad account's text is gone. Phantom builds that request itself and called it invalid ("This sign-in request is
// invalid"); the account now opens with one plain message signature when it is needed (lib/client/virtualStarknet.ts).
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { onWalletsChange, walletsFor, type Connected, type FoundWallet } from "./communityWallets";
import { getHub, getHubServer, subscribeHub } from "./wallets/hub";

export function useHubSolana(): { sol: Connected | null; solWallets: FoundWallet[]; connectSol: (w: FoundWallet) => Promise<void> } {
  const [solWallets, setSolWallets] = useState<FoundWallet[]>([]);
  useEffect(() => {
    const refresh = () => setSolWallets(walletsFor("solana"));
    refresh();
    const t = setTimeout(refresh, 800);
    const off = onWalletsChange(refresh);
    return () => { clearTimeout(t); off(); };
  }, []);
  const hub = useSyncExternalStore(subscribeHub, getHub, getHubServer);
  const hubSol = hub.conns.solana;
  const sol = useMemo<Connected | null>(() => {
    if (!hubSol) return null;
    const w = solWallets.find((x) => x.name === hubSol.name);
    if (!w) return null;
    const account = w.standard?.accounts.find((a) => a.address === hubSol.address);
    return { wallet: w, address: hubSol.address, account };
  }, [hubSol, solWallets]);
  const connectSol = async (w: FoundWallet) => {
    const { connectStdWallet } = await import("./wallets/adapters");
    await connectStdWallet("solana", w.name);
  };
  return { sol, solWallets, connectSol };
}
