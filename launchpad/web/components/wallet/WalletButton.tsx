"use client";
// The ONE connect button (nav) and the per-page "Connect <network>" button. Both open the same
// sheet (components/wallet/WalletSheet.tsx, rendered by WalletHost); the page button opens it
// filtered to its network.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { CaretDown, Wallet } from "@/components/icons";
import { emitIntent, getHub, openWalletSheet } from "@/lib/client/wallets/hub";
import { NETWORK_META, NETWORKS, shortAddress, type Network } from "@/lib/client/wallets/core";
import { useHub } from "@/lib/client/wallets/useWallets";
import { isWalletNetwork, walletNetworksOnly } from "@/lib/walletChains";
import { WalletChainNote } from "./WalletChainNote";
import { useChain } from "@/components/ChainProvider";
import { useStarkpadActive } from "@/components/starknet/StarkpadTheme";
import { preferredNetwork } from "@/lib/client/wallets/connectFlow";

/** The network the page trades with (one tap connects it; lib/client/wallets/connectFlow.ts). */
function usePageNetwork(): Network {
  const { cfg } = useChain();
  const starkpad = useStarkpadActive();
  return preferredNetwork({ starkpad, chainKey: cfg?.key, kind: (cfg as { kind?: string } | undefined)?.kind });
}

function useMounted() {
  const [m, setM] = useState(false);
  useEffect(() => setM(true), []);
  return m;
}

/** The one network of this site's wallets, drawn in place. */
const Ether = ({ size }: { size: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path fill="#8FFCF3" d="M12 3v6.651l5.625 2.516z" /><path fill="#CABCF8" d="m12 3-5.625 9.166L12 9.653z" /><path fill="#CBA7F5" d="M12 16.478V21l5.625-7.784z" />
    <path fill="#74A0F3" d="M12 21v-4.522l-5.625-3.262z" /><path fill="#CBA7F5" d="m12 15.43 5.625-3.263L12 9.652z" /><path fill="#74A0F3" d="M6.375 12.167 12 15.43V9.652z" />
  </svg>
);
const Spin = () => <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" />;

/** The nav's wallet control: "Connect" when nothing is connected, otherwise the connected
 *  networks' logos + the main address, opening the account panel. `variant="starkpad"` keeps
 *  STARKPad's own CTA styling (and leads with the Starknet address). */
export function WalletButton({ variant = "nav", fullWidth = false }: { variant?: "nav" | "starkpad"; fullWidth?: boolean }) {
  const mounted = useMounted();
  const hub = useHub();
  const { status } = useAccount();
  const pageNet = usePageNetwork();
  // Same footprint before and after hydration, so the header never reflows. Before mount BOTH are rendered and CSS shows
  // one (app/globals.css .wallet-pre-*): a browser that remembers a wallet (html[data-wallet-saved], set before paint by
  // lib/client/earlyInput.ts) keeps the quiet placeholder while it reconnects; a new visitor gets the real Connect from
  // the first paint, and a tap on it before hydration opens the sheet right after (data-early-click, replayed).
  if (!mounted) {
    const starkCta = variant === "starkpad";
    return (
      <>
        <button
          type="button"
          onClick={() => openWalletSheet({ view: "connect", prefer: pageNet, auto: true })}
          data-early-click="wallet-connect"
          aria-haspopup="dialog"
          aria-label="Connect wallet"
          className={clsx(
            "wallet-pre-connect",
            starkCta ? "flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold text-[var(--cta-ink)]" : "btn-primary min-h-[40px] px-3 py-1.5 text-xs",
            fullWidth && "w-full justify-center !py-3.5 !text-[14px]",
          )}
          style={starkCta ? { background: "linear-gradient(90deg,var(--cta-a),var(--cta-b))" } : undefined}
        >
          <Wallet size={14} /> <span className={fullWidth ? "inline" : "hidden sm:inline"}>Connect</span>
        </button>
        <div className="wallet-pre-saved nav-control flex h-10 items-center px-3 text-xs text-mut opacity-60" aria-hidden>wallet…</div>
      </>
    );
  }
  // Only the networks the wallet allowlist offers (lib/walletChains.ts).
  const nets = walletNetworksOnly(NETWORKS).filter((n) => hub.conns[n]);
  const restoring = nets.length === 0 && (hub.restoring.length > 0 || status === "reconnecting");
  if (restoring) {
    return (
      <div className="nav-control flex h-10 shrink-0 items-center gap-2 px-3 text-xs font-semibold text-mut" aria-live="polite">
        <Spin /> <span className="hidden sm:inline">Reconnecting…</span>
      </div>
    );
  }
  if (!nets.length) {
    const starkCta = variant === "starkpad";
    return (
      <button
        type="button"
        onClick={() => openWalletSheet({ view: "connect", prefer: pageNet, auto: true })}
        data-early-click={"wallet-connect" /* tapped before hydration: the sheet opens right after it (lib/client/earlyInput.ts) */}
        aria-haspopup="dialog"
        aria-label="Connect wallet"
        className={clsx(
          starkCta ? "flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold text-[var(--cta-ink)]" : "btn-primary min-h-[40px] px-3 py-1.5 text-xs",
          fullWidth && "w-full justify-center !py-3.5 !text-[14px]",
        )}
        style={starkCta ? { background: "linear-gradient(90deg,var(--cta-a),var(--cta-b))" } : undefined}
      >
        <Wallet size={14} /> <span className={fullWidth ? "inline" : "hidden sm:inline"}>Connect</span>
      </button>
    );
  }
  const lead: Network = variant === "starkpad" && hub.conns.starknet ? "starknet" : nets[0];
  return (
    <button
      type="button"
      onClick={() => openWalletSheet({ view: "account" })}
      aria-haspopup="dialog"
      aria-label={`Wallets: ${nets.map((n) => NETWORK_META[n].label).join(", ")} connected`}
      className={clsx("nav-control flex h-10 shrink-0 items-center gap-2 px-2.5 text-xs font-semibold transition hover:border-white/20", fullWidth && "w-full justify-center")}
    >
      <span className="flex items-center -space-x-1.5">
        {nets.slice(0, 3).map((n) => (
          <span key={n} className="grid h-5 w-5 place-items-center rounded-full border border-black/40 bg-[rgb(var(--surface-strong-rgb))]">
            <Ether size={13} />
          </span>
        ))}
        {nets.length > 3 && <span className="grid h-5 min-w-5 place-items-center rounded-full border border-black/40 bg-[rgb(var(--surface-strong-rgb))] px-1 text-[9px] text-mut">+{nets.length - 3}</span>}
      </span>
      <span className="num hidden md:inline">{shortAddress(hub.conns[lead]!.address)}</span>
      <CaretDown size={13} className="text-mut" />
    </button>
  );
}

/** For a page that needs one network's address: a single "Connect <network>" button that opens
 *  the shared sheet filtered to that network's wallets. Renders nothing once it is connected,
 *  unless `whenConnected` is given. */
export function ConnectNetworkButton({
  network, label, fullWidth = false, className, whenConnected,
}: { network: Network; label?: string; fullWidth?: boolean; className?: string; whenConnected?: React.ReactNode }) {
  const mounted = useMounted();
  const hub = useHub();
  const meta = NETWORK_META[network];
  if (!isWalletNetwork(network)) return <WalletChainNote className={className} />;
  if (mounted && hub.conns[network]) return <>{whenConnected ?? null}</>;
  const restoring = mounted && hub.restoring.includes(network);
  return (
    <button
      type="button"
      disabled={restoring}
      onClick={() => openWalletSheet({ network, view: "connect", auto: true })}
      data-early-click={`wallet-connect-${network}` /* lib/client/earlyInput.ts */}
      aria-haspopup="dialog"
      className={clsx("btn-primary btn-sm gap-2", fullWidth && "w-full justify-center !py-3 !text-[14px]", className)}
    >
      {restoring ? <Spin /> : <Wallet size={14} />}
      {restoring ? "Reconnecting…" : label ?? `Connect ${meta.label}`}
    </button>
  );
}

/** A page's connect prompt for one network (title + one button into the shared sheet). The page
 *  renders it while ITS OWN wallet hook has no account. If the sheet already holds this network
 *  (the page hook has not adopted it yet), it hands the connection over instead of asking again. */
export function NetworkConnectPrompt({ network, title }: { network: Network; title?: string }) {
  const mounted = useMounted();
  const hub = useHub();
  const allowed = isWalletNetwork(network);
  const c = mounted && allowed ? hub.conns[network] : undefined;
  // Mounted after the sheet connected: offer the connection to the page's hook once, after its
  // own effects have subscribed (child effects run before the parent's).
  const handedTo = c ? `${c.name}|${c.address}` : "";
  useEffect(() => {
    if (!handedTo) return;
    const t = setTimeout(() => { const cur = getHub().conns[network]; if (cur) emitIntent(network, { type: "connect", conn: cur }); }, 0);
    return () => clearTimeout(t);
  }, [handedTo, network]);
  if (!allowed) return <WalletChainNote />;
  return (
    <div className="space-y-1.5">
      {title && <span className="label block">{title}</span>}
      {c ? (
        <button type="button" className="btn-primary btn-sm w-full justify-center gap-2" onClick={() => emitIntent(network, { type: "connect", conn: c })}>
          <Ether size={14} /> Use {c.name} · <span className="num">{shortAddress(c.address)}</span>
        </button>
      ) : (
        <ConnectNetworkButton network={network} fullWidth />
      )}
    </div>
  );
}
