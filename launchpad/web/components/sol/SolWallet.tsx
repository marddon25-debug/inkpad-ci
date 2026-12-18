"use client";
// The Solana connect list and account bar shared by the /dev Solana panel and the Solana market
// page. Wallets come from the Wallet Standard registry (lib/sol/wallet.ts).
import { useEffect, useState } from "react";
import type { SolanaConfig } from "@/lib/chains";
import { formatUnits, solRpc, type SolRpc } from "@/lib/sol/padSol";
import type { SolanaWalletState } from "@/lib/sol/wallet";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";

export const SolSpinner = () => <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;

export const shortSol = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

const rpcs = new Map<string, SolRpc>();
/** One RPC client per URL. */
export function rpcFor(cfg: SolanaConfig): SolRpc {
  let r = rpcs.get(cfg.rpcUrl);
  if (!r) { r = solRpc(cfg.rpcUrl); rpcs.set(cfg.rpcUrl, r); }
  return r;
}

/** Not connected on this page: one button into the shared wallet sheet, filtered to Solana
 *  wallets. The sheet connects the same Wallet Standard wallet this page's hook signs with, and the
 *  hook adopts it (lib/sol/wallet.ts follows the sheet). `w`/`onError` stay for the callers. */
export function SolConnectList({ title }: { w: SolanaWalletState; title: string; onError: (msg: string) => void }) {
  return <NetworkConnectPrompt network="solana" title={title} />;
}

/** SOL balance of the connected account, re-read when `tick` changes. null = unread. */
export function useSolBalance(cfg: SolanaConfig, addr: string | null, tick: number): bigint | null {
  const [bal, setBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!addr) { setBal(null); return; }
    let live = true;
    rpcFor(cfg).getBalance(addr as never).then((b) => { if (live) setBal(b); }, () => { if (live) setBal(null); });
    return () => { live = false; };
  }, [cfg, addr, tick]);
  return bal;
}

export function SolAccountBar({ cfg, w, balance }: { cfg: SolanaConfig; w: SolanaWalletState; balance: bigint | null }) {
  if (!w.address) return null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-mut">
        <span className="truncate">{w.wallet?.name} · <span className="font-mono">{shortSol(w.address)}</span> · {balance === null ? "- SOL" : `${formatUnits(balance, 9, 4)} SOL`}</span>
        <button type="button" onClick={() => void w.disconnect()} className="shrink-0 text-acc hover:underline">Disconnect</button>
      </div>
      {w.wrongNetwork && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
          This account does not list <b>{cfg.label}</b>. Switch your wallet to {cfg.network} (in its developer or network settings) and reconnect.
        </p>
      )}
    </div>
  );
}
