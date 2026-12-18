"use client";
// Keeps the per-page Sui (dapp-kit) and Aptos (wallet adapter) providers in step with the shared
// connect sheet (lib/client/wallets/hub.ts), in both directions:
//   - the sheet connected / disconnected the network  -> this provider follows (silently: the
//     wallet already approved the site a moment ago);
//   - this provider connected / disconnected on its own -> the sheet hears about it.
// Rendered INSIDE each provider. Nothing here signs: the provider's signing hooks are untouched.
import { useEffect, useRef } from "react";
import { useConnectWallet, useCurrentAccount, useCurrentWallet, useDisconnectWallet, useWallets } from "@mysten/dapp-kit";
import { onIntent, report } from "@/lib/client/wallets/hub";

export function SuiHubBridge() {
  const wallets = useWallets();
  const account = useCurrentAccount();
  const { currentWallet } = useCurrentWallet();
  const { mutate: connect } = useConnectWallet();
  const { mutate: disconnect } = useDisconnectWallet();
  const live = useRef({ account, currentWallet });
  live.current = { account, currentWallet };

  const prev = useRef("");
  useEffect(() => {
    const key = account && currentWallet ? `${currentWallet.name}|${account.address}` : "";
    if (key === prev.current) return;
    const was = prev.current;
    prev.current = key;
    if (key && currentWallet && account) report("sui", { name: currentWallet.name, icon: String(currentWallet.icon ?? ""), address: account.address });
    else if (was) report("sui", null);
  }, [account, currentWallet]);

  useEffect(() => onIntent("sui", (i) => {
    const cur = live.current;
    if (i.type === "disconnect") { if (cur.currentWallet) disconnect(); return; }
    const w = wallets.find((x) => x.name === i.conn.name);
    if (!w || (cur.currentWallet?.name === w.name && cur.account?.address === i.conn.address)) return;
    connect({ wallet: w, accountAddress: i.conn.address, silent: true });
  }), [wallets, connect, disconnect]);
  return null;
}
