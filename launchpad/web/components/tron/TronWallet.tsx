"use client";
// TronLink connect button + account bar (T-address, TRX balance, network check), shared by the
// /dev Tron tab and the Tron market page.
import { useEffect, useState } from "react";
import type { TronConfig } from "@/lib/chains";
import { shortTron } from "@/lib/tron/address";
import { formatUnits } from "@/lib/tron/curve";
import { gridFor } from "@/lib/tron/grid";
import { readTrxBalance } from "@/lib/tron/pad";
import type { TronWalletState } from "@/lib/tron/wallet";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";

export const TronSpinner = () => <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;

/** TRX balance (sun) of `addr`, re-read when `tick` changes. null = unread. */
export function useTrxBalance(cfg: TronConfig, addr: string | null, tick: number): bigint | null {
  const [bal, setBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!addr) { setBal(null); return; }
    let live = true;
    readTrxBalance(gridFor(cfg.fullHost), addr).then((b) => { if (live) setBal(b); }, () => { if (live) setBal(null); });
    return () => { live = false; };
  }, [cfg.fullHost, addr, tick]);
  return bal;
}

/** Not connected on this page: one button into the shared wallet sheet, filtered to Tron. The
 *  sheet connects the ONE TronLink adapter this page's hook listens to, so the page follows. */
export function TronConnect({ title }: { w: TronWalletState; title: string; onError: (msg: string) => void }) {
  return (
    <div className="space-y-1.5">
      <span className="label block">{title}</span>
      <ConnectNetworkButton network="tron" fullWidth />
    </div>
  );
}

export function TronAccountBar({ cfg, w, balance }: { cfg: TronConfig; w: TronWalletState; balance: bigint | null }) {
  const [err, setErr] = useState("");
  if (!w.address) return null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-mut">
        <span className="truncate">TronLink · <span className="font-mono" title={w.address}>{shortTron(w.address)}</span> · {balance === null ? "- TRX" : `${formatUnits(balance, 6, 4)} TRX`}</span>
        <button type="button" onClick={() => void w.disconnect()} className="shrink-0 text-acc hover:underline">Disconnect</button>
      </div>
      {(w.wrongNetwork || (w.address && w.chainId === null)) && (
        <div className="space-y-1 rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn" role="alert">
          <p>
            {w.chainId === null ? "Could not read TronLink's network." : <>TronLink is on another network ({w.chainId}).</>} This page trades on <b>{cfg.label}</b>
            {" "}({cfg.chainIdHex}); nothing can be signed until they match.
          </p>
          <button type="button" className="text-acc hover:underline" onClick={() => w.switchNetwork().catch((e) => setErr(e instanceof Error ? e.message : String(e)))}>Switch TronLink to {cfg.label}</button>
          {err && <p className="text-danger">{err}</p>}
        </div>
      )}
    </div>
  );
}
