"use client";
// The Stellar connect list and account bar shared by the launch form and the market page.
// Wallets come from the Stellar Wallets Kit modules (lib/stellar/wallet.ts).
import { useEffect, useState } from "react";
import type { StellarConfig } from "@/lib/chains";
import { formatUnits } from "@/lib/stellar/curve";
import { readAccount, type AccountState } from "@/lib/stellar/pad";
import { rpcFor } from "@/lib/stellar/rpc";
import type { StellarWalletState } from "@/lib/stellar/wallet";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";

export const StlSpinner = () => <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;
export const shortStl = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Not connected on this page: one button into the shared wallet sheet, filtered to Stellar
 *  wallets (Freighter, xBull, LOBSTR, Albedo, Hana, Rabet). The sheet asks the same kit module this
 *  page's hook signs with, and the hook adopts it (lib/stellar/wallet.ts follows the sheet). */
export function StellarConnectList({ title }: { w: StellarWalletState; title: string; onError: (msg: string) => void }) {
  return <NetworkConnectPrompt network="stellar" title={title} />;
}

/** The connected account's XLM (spendable after the network's minimum balance). `account` null
 *  = the account does not exist yet; `error` = couldn't read (never shown as 0). */
export function useStellarAccount(cfg: StellarConfig, addr: string | null, tick: number): { account?: AccountState | null; error?: string } | null {
  const [st, setSt] = useState<{ account?: AccountState | null; error?: string } | null>(null);
  useEffect(() => {
    if (!addr) { setSt(null); return; }
    let live = true;
    readAccount(rpcFor(cfg), addr).then(
      (account) => { if (live) setSt({ account }); },
      (e) => { if (live) setSt((p) => ({ account: p?.account, error: e instanceof Error ? e.message : String(e) })); },
    );
    return () => { live = false; };
  }, [cfg, addr, tick]);
  return st;
}

export function StellarAccountBar({ cfg, w, acct }: { cfg: StellarConfig; w: StellarWalletState; acct: ReturnType<typeof useStellarAccount> }) {
  if (!w.address) return null;
  const bal = acct?.account ? `${formatUnits(acct.account.spendable, 7, 4)} XLM` : acct?.account === null ? "not funded" : acct?.error ? "XLM: couldn't read" : "- XLM";
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-mut">
        <span className="truncate">{w.wallet?.productName} · <span className="font-mono">{shortStl(w.address)}</span> · <span data-testid="stl-xlm">{bal}</span></span>
        <button type="button" onClick={() => void w.disconnect()} className="shrink-0 text-acc hover:underline">Disconnect</button>
      </div>
      {w.networkMismatch && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn" role="alert">
          Your wallet is set to <b>{w.networkMismatch}</b>. Switch it to <b>{cfg.label}</b>; nothing will be signed until it matches.
        </p>
      )}
      {acct?.account === null && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] text-warn">This account does not exist on {cfg.label} yet. Send it some XLM first{cfg.network === "testnet" ? " (testnet: fund it from Friendbot in your wallet)" : ""}.</p>
      )}
    </div>
  );
}
