"use client";
import { useEffect, useState } from "react";
import { isVirtualHost } from "@/lib/starknet/virtualHost";
import dynamic from "next/dynamic";
import { shortAddr } from "@/lib/format";
import { disconnectStarknet, useStarknetWallet } from "@/lib/client/starknetWallet";
import { ConnectNetworkButton, WalletButton } from "@/components/wallet/WalletButton";
import { HolderBadge, useStarkpadHolder } from "./HolderBadge";
import { useAccount } from "wagmi";

// the STARKPad account panel (EVM / Solana wallet -> own Starknet account); loaded only when opened
const VirtualWallet = dynamic(() => import("./VirtualWallet").then((m) => m.VirtualWallet), { ssr: false });

/** Connect / show the Starknet wallet. Argent (Ready) and Braavos register through Wallet Standard
 *  or inject `window.starknet_*`; MetaMask runs Starknet through Consensys' Starknet Snap, which
 *  MetaMask offers to install the first time it connects. All are found. Without any Starknet wallet,
 *  an EVM or Solana wallet opens the user's own STARKPad account (components/starknet/VirtualWallet.tsx). */
export function StarknetConnect({ compact = false }: { compact?: boolean }) {
  const { conn, address } = useStarknetWallet();
  const [open, setOpen] = useState(false);
  const [offer, setOffer] = useState(false);
  const holder = useStarkpadHolder(conn ? address : null);
  useEffect(() => setOffer(isVirtualHost(window.location.host)), []);
  // An EVM (or Solana) wallet already connected: ONE button opens the user's own Starknet account from it.
  const evm = useAccount();
  const [sol, setSol] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!offer || conn) return;
    void import("@/lib/client/virtualStarknet").then((m) => m.sourceWallets()).then((w) => setSol(w.solana)).catch(() => {});
  }, [offer, conn, evm.address]);
  const quick = async (kind: "evm" | "solana") => {
    setBusy(true);
    setErr("");
    try { await (await import("@/lib/client/virtualStarknet")).unlockVirtualStarknet(kind); }
    catch (e) { setErr(String((e as Error)?.message ?? e)); }
    finally { setBusy(false); }
  };
  if (conn)
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="rounded-full border border-line px-2 py-1">
            {conn.wallet.name} · <span className="num">{shortAddr(address)}</span>
          </span>
          <HolderBadge info={holder} />
          {/* a linked account (EVM-signed, lib/client/linkedStarknet.ts) has no key to manage: it disconnects like a wallet */}
          {conn.wallet.local && !conn.wallet.id.startsWith("linked:") ? (
            <button type="button" className="text-mut hover:text-fg" onClick={() => setOpen((x) => !x)}>{open ? "close" : "manage"}</button>
          ) : (
            <button type="button" className="text-mut hover:text-fg" onClick={disconnectStarknet}>
              disconnect
            </button>
          )}
        </div>
        {open && conn.wallet.local && !conn.wallet.id.startsWith("linked:") && <VirtualWallet onClose={() => setOpen(false)} />}
      </div>
    );
  // Not connected: ONE button into the shared wallet sheet, filtered to Starknet wallets (Ready,
  // Braavos, OKX, Bitget, Keplr… and MetaMask's Starknet Snap). It connects through the same
  // Starknet store this component reads, so every STARKPad panel sees the account at once.
  return (
    <div className="space-y-2">
      {offer && !compact && (evm.address || sol) && (
        <button type="button" disabled={busy} onClick={() => void quick(evm.address ? "evm" : "solana")} className="btn-primary min-h-11 w-full" data-virtual-quick>
          {busy ? "Check your wallet: sign the free message…" : `Use your ${evm.address ? "EVM" : "Solana"} wallet on Starknet (${shortAddr(evm.address ?? sol ?? "")})`}
        </button>
      )}
      {err && <p role="alert" className="text-center text-xs text-danger">{err}</p>}
      <ConnectNetworkButton network="starknet" className={compact ? "!text-[12px]" : undefined} />
      {offer && !compact && !open && (
        <button type="button" onClick={() => setOpen(true)} className="block min-h-10 w-full text-center text-[11.5px] text-mut underline-offset-2 hover:text-fg hover:underline" data-virtual-open>
          No Starknet wallet? Use MetaMask, Phantom or any EVM / Solana wallet
        </button>
      )}
      {offer && open && <VirtualWallet onClose={() => setOpen(false)} />}
    </div>
  );
}

/** STARKPad's header button: the shared wallet button in STARKPad's own CTA style. */
export function StarknetHeaderConnect() {
  return <WalletButton variant="starkpad" />;
}
