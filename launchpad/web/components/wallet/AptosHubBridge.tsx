"use client";
// Keeps the per-page Sui (dapp-kit) and Aptos (wallet adapter) providers in step with the shared
// connect sheet (lib/client/wallets/hub.ts), in both directions:
//   - the sheet connected / disconnected the network  -> this provider follows (silently: the
//     wallet already approved the site a moment ago);
//   - this provider connected / disconnected on its own -> the sheet hears about it.
// Rendered INSIDE each provider. Nothing here signs: the provider's signing hooks are untouched.
import { useEffect, useRef } from "react";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { onIntent, report } from "@/lib/client/wallets/hub";

export function AptosHubBridge() {
  const { account, connected, wallet, connect, disconnect } = useWallet();
  const addr = connected && account?.address ? String(account.address) : "";
  const live = useRef({ addr, name: wallet?.name ?? "" });
  live.current = { addr, name: wallet?.name ?? "" };

  const prev = useRef("");
  useEffect(() => {
    const key = addr && wallet ? `${wallet.name}|${addr}` : "";
    if (key === prev.current) return;
    const was = prev.current;
    prev.current = key;
    if (key && wallet) report("aptos", { name: wallet.name, icon: String(wallet.icon ?? ""), address: addr });
    else if (was) report("aptos", null);
  }, [addr, wallet]);

  useEffect(() => onIntent("aptos", (i) => {
    const cur = live.current;
    if (i.type === "disconnect") { if (cur.addr) void Promise.resolve(disconnect()).catch(() => {}); return; }
    if (cur.name === i.conn.name && cur.addr && BigInt(cur.addr) === BigInt(i.conn.address)) return;
    void Promise.resolve(connect(i.conn.name)).catch(() => {});
  }), [connect, disconnect]);
  return null;
}
