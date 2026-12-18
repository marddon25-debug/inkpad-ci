"use client";
// THE connect sheet: every wallet the browser really has (detected - nothing guessed), each with
// every chain it covers as logos (lib/client/wallets/core.ts CATALOG is the support table);
// "Get a wallet" links for popular ones that are not installed; and the account panel (every
// connected network, its address and what it holds in USD, per-network and all-at-once
// disconnect). ONE NETWORK AT A TIME: pick a wallet, then one network (EVM is one pick for every
// EVM chain), and only that is connected; another network is a separate "Connect another
// network". Opened from the nav button, or pre-filtered by any page's "Connect <network>".
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { ChainLogo } from "@/components/ChainLogo";
import { Check, Close, Copy, ExternalLink, Info, Wallet } from "@/components/icons";
import { useStarkpadActive } from "@/components/starknet/StarkpadTheme";
import { cancelConnect, checkStillConnected, connectOne, disconnectAll, disconnectNet, discoverAll, rescan } from "@/lib/client/wallets/adapters";
import { closeWalletSheet, setSheet, type HubState, type StepState } from "@/lib/client/wallets/hub";
import {
  CATALOG, NETWORK_META, NETWORKS, shortAddress,
  type Network, type WalletGroup,
} from "@/lib/client/wallets/core";
import { evmSummary } from "@/lib/client/wallets/coverage";
import { appOpensFor, autoPick, choicesFor, handoffsFor, oneTapNetwork, NO_ANSWER_HINT_MS } from "@/lib/client/wallets/connectFlow";
import { useHub, useWalletGroups } from "@/lib/client/wallets/useWallets";
import { PnlSummary } from "@/components/MyPnl";
import { walletNetworksOnly, WALLET_CHAINS_NOTE } from "@/lib/walletChains";
import { LinkedSolanaRow } from "@/components/starknet/LinkedStarknet";
import dynamic from "next/dynamic";
import { useStarknetWallet, VIRTUAL_WALLET_ID } from "@/lib/client/starknetWallet";
import { isVirtualHost } from "@/lib/starknet/virtualHost";
// Each EVM / Solana wallet's ONE STARKPad account, right under that wallet (owner 2026-12-10): address, copy, explorer,
// total and holdings with no signature when this browser remembers it; "Unlock to trade" signs once.
const StarkpadAccountCard = dynamic(() => import("@/components/starknet/VirtualWallet").then((m) => m.StarkpadAccountCard), { ssr: false });

// The wallet allowlist (lib/walletChains.ts): the only networks this sheet lists, offers or shows.
const WALLET_NETS: readonly Network[] = walletNetworksOnly(NETWORKS);

const fmtUsd = (v: number) =>
  v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(v >= 1e4 ? 1 : 2)}K` : `$${v.toFixed(2)}`;

/** Where to look an address up, per network. EVM spans many chains, so it has none. */
const EXPLORER: Partial<Record<Network, (a: string) => string>> = {
  starknet: (a) => `https://voyager.online/contract/${a}`,
  solana: (a) => `https://solscan.io/account/${a}`,
  sui: (a) => `https://suiscan.xyz/mainnet/account/${a}`,
  aptos: (a) => `https://explorer.aptoslabs.com/account/${a}?network=mainnet`,
  near: (a) => `https://nearblocks.io/address/${a}`,
  stellar: (a) => `https://stellar.expert/explorer/public/account/${a}`,
  tron: (a) => `https://tronscan.org/#/address/${a}`,
};

function WalletIcon({ src, size = 28 }: { src?: string; size?: number }) {
  const [bad, setBad] = useState(false);
  if (!src || bad) return <span className="grid shrink-0 place-items-center rounded-lg bg-white/[0.06] text-mut" style={{ width: size, height: size }}><Wallet size={Math.round(size * 0.55)} /></span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" width={size} height={size} className="shrink-0 rounded-lg" style={{ width: size, height: size }} onError={() => setBad(true)} />;
}

const STEP_TEXT: Record<StepState, string> = { pending: "Waiting", connecting: "Approve in your wallet…", done: "Connected", skipped: "Declined in your wallet. Tap Connect to try again.", failed: "Did not connect. Tap Connect to try again." };

function Spinner({ size = 14 }: { size?: number }) {
  return <span className="inline-block shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" style={{ width: size, height: size }} />;
}

export function WalletSheet() {
  const hub = useHub();
  const groups = useWalletGroups();
  const { view, filter } = hub.sheet;
  const panelRef = useRef<HTMLDivElement>(null);
  const starkpad = useStarkpadActive();
  const connectedNets = WALLET_NETS.filter((n) => hub.conns[n]);

  // The sheet is the moment someone wants a wallet: load the SDK-discovered ecosystems now,
  // and keep re-scanning a few seconds for wallets that inject late.
  useEffect(() => discoverAll(), []);
  // (a wallet locked or disconnected in its own window is asked again when the sheet opens: never shown connected when it is not)
  useEffect(() => { checkStillConnected(); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") closeWalletSheet(); };
    document.addEventListener("keydown", key);
    const prev = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>("button, a")?.focus();
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", key); document.body.style.overflow = overflow; prev?.focus?.(); };
  }, []);

  // already connected and on the connect tab: it is adding one, not connecting the first
  const title = view === "account" ? "Your wallets" : filter ? `Connect ${NETWORK_META[filter].label}` : anyConnected(hub) ? "Add a wallet" : "Connect a wallet";
  return (
    <div className="fixed inset-0 z-[80]" data-wallet-sheet>
      <div className="absolute inset-0 bg-black/70" onClick={closeWalletSheet} aria-hidden />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={clsx(
          "popover-panel absolute flex flex-col overflow-hidden",
          // phone: a bottom sheet; wider: a card under the header's right edge
          "inset-x-0 bottom-0 max-h-[90dvh] rounded-b-none sm:inset-x-auto sm:bottom-auto sm:right-4 sm:top-16 sm:max-h-[calc(100dvh-5.5rem)] sm:w-[26rem] sm:rounded-b-[14px]",
        )}
      >
        <div className="flex items-center gap-2 border-b border-white/[0.07] px-4 py-3">
          <h2 className="min-w-0 flex-1 truncate font-display text-[15px] font-semibold text-white">{title}</h2>
          {connectedNets.length > 0 && (
            <div className="flex rounded-lg border border-white/[0.08] p-0.5 text-[11px] font-semibold" role="tablist">
              <button type="button" role="tab" aria-selected={view === "account"} onClick={() => setSheet({ view: "account", filter: null })}
                className={clsx("rounded-md px-2.5 py-1", view === "account" ? "bg-white/[0.08] text-white" : "text-mut hover:text-fg")}>Wallets</button>
              <button type="button" role="tab" aria-selected={view === "connect"} onClick={() => setSheet({ view: "connect" })}
                className={clsx("rounded-md px-2.5 py-1", view === "connect" ? "bg-white/[0.08] text-white" : "text-mut hover:text-fg")}>Connect</button>
            </div>
          )}
          <button type="button" onClick={closeWalletSheet} aria-label="Close" className="grid h-8 w-8 place-items-center rounded-lg text-mut hover:bg-white/[0.06] hover:text-fg"><Close size={15} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4 pt-3">
          {view === "account" && connectedNets.length + hub.restoring.length > 0
            ? <AccountView hub={hub} starkpad={starkpad} />
            : <ConnectView hub={hub} groups={groups} filter={filter} />}
        </div>
      </div>
    </div>
  );
}

// ── Connect ──────────────────────────────────────────────────────────────────────────────
// ONE clear path (owner 2026-11-11: "it's not simple .. needs to be simple"): the wallets this browser has, big, one tap
// each, connecting the network of the page you are on. Exactly one such wallet and you came from a Connect button: it
// connects at once, no list. Everything else (WalletConnect when a wallet is installed, install links, the chain list)
// sits behind "More wallets" / "Which chains?". A phone without a wallet gets "Open in <wallet app>" links that reopen
// this exact page inside that app, and WalletConnect; never an extension install list.
function ConnectView({ hub, groups, filter }: { hub: HubState; groups: WalletGroup[]; filter: Network | null }) {
  const starkCtx = useStarkpadActive() || filter === "starknet";
  const prefer: Network | null = filter ?? hub.sheet.prefer ?? (starkCtx ? "starknet" : null);
  const target: Network = prefer ?? "evm";
  // A wallet listed here: it can connect a network on offer, or (no filter) it was detected at all, including an
  // installed wallet that has nothing connectable yet (locked). A wallet that only covers networks outside the
  // allowlist is not listed.
  const visible = groups.filter((g) => (filter || g.networks.length ? choicesFor(g, filter, prefer).length > 0 : true));
  // the wallets that connect the page's network first
  const installed = visible.filter((g) => !g.web).sort((a, b) => Number(oneTapNetwork(b, filter, prefer) === target) - Number(oneTapNetwork(a, filter, prefer) === target));
  // a web wallet (WalletConnect: EVM) only where it can connect the page's network
  const web = visible.filter((g) => g.web && (!!filter || oneTapNetwork(g, filter, prefer) === target));
  const missing = WALLET_NETS.filter((n) => !hub.conns[n]);
  const busy = !!hub.progress && Object.values(hub.progress.steps).some((s) => s?.state === "connecting" || s?.state === "pending");
  const [stuck, setStuck] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) { setStuck(false); return; }
    const t = setTimeout(() => setStuck(true), NO_ANSWER_HINT_MS);
    return () => clearTimeout(t);
  }, [busy]);
  // Exactly one installed wallet for this network and the sheet came from a Connect button: connect it now. Wallets
  // that inject late are waited for (2.5 s), then the list stays as it is.
  const auto = !!hub.sheet.auto;
  const pick = auto && !busy && !hub.conns[target] ? autoPick(groups, filter, prefer) : null;
  useEffect(() => {
    if (!auto) return;
    if (pick) { setSheet({ auto: false }); void connectOne(pick.g, pick.net); return; }
    const t = setTimeout(() => setSheet({ auto: false }), 2500);
    return () => clearTimeout(t);
  }, [auto, pick]);

  const detectedIds = new Set(groups.map((g) => g.id));
  const toGet = CATALOG.filter((c) => !c.web && c.popular && !detectedIds.has(c.id) && c.networks.includes(target))
    // a non-EVM network: its own wallets first (Braavos, Ready before OKX / MetaMask's snap); EVM: widest coverage first
    .sort((a, b) => (target !== "evm" ? a.networks.length - b.networks.length : b.networks.length - a.networks.length)).slice(0, 8);
  const isMobile = typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const reconnect = WALLET_NETS.filter((n) => hub.remembered[n] && !hub.conns[n] && !hub.restoring.includes(n) && (!filter || n === filter));
  const none = installed.length === 0;
  const handoffs = handoffsFor(target);

  return (
    <div className="space-y-4">
      {filter && (
        <div className="flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[12px] text-mut">
          <ChainLogo bare chainKey={NETWORK_META[filter].logoKey} label={NETWORK_META[filter].label} size={16} />
          <span className="min-w-0 flex-1">For {NETWORK_META[filter].label}{filter === "evm" ? ": one connection covers every EVM chain" : ""}</span>
          <button type="button" className="shrink-0 font-semibold text-acc hover:underline" onClick={() => setSheet({ filter: null })}>Other networks</button>
        </div>
      )}
      {stuck && (
        <div className="rounded-xl border border-warn/30 bg-warn/[0.07] px-3 py-2.5 text-[13px] leading-snug text-warn" role="status">
          No answer yet. Open your wallet (it may be locked or behind this window) and approve, or{" "}
          <button type="button" onClick={cancelConnect} className="font-semibold underline">start over</button>.
        </div>
      )}
      {reconnect.length > 0 && (
        <div className="space-y-1">
          <div className="label px-1">Last time</div>
          {reconnect.map((n) => {
            const r = hub.remembered[n]!;
            const g = groups.find((x) => x.id === r.brand && x.entries[n]);
            return (
              <div key={n} className="flex items-center gap-2 rounded-xl px-2 py-1.5 text-[12px]">
                <ChainLogo bare chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={16} />
                <span className="min-w-0 flex-1 truncate"><b className="text-fg">{r.name}</b> <span className="num text-mut">{shortAddress(r.address)}</span></span>
                {g ? <button type="button" disabled={busy} className="btn-ghost btn-sm !min-h-8 !px-2.5 !text-[12px]" onClick={() => void connectOne(g, n)}>Reconnect</button>
                  : <span className="text-[11px] text-mut">not detected</span>}
              </div>
            );
          })}
        </div>
      )}

      {!none && (
        <section className="space-y-1.5" aria-label="Wallets in this browser">
          {installed.map((g) => <GroupRow key={g.id} g={g} hub={hub} filter={filter} prefer={prefer} busy={busy} open={picking === g.id} onOpen={(v) => setPicking(v ? g.id : null)} />)}
        </section>
      )}

      {none && isMobile && (
        <section className="space-y-1.5" aria-label="Open in a wallet app">
          <p className="px-1 text-[13px] leading-snug text-fg">Open this page in your wallet app:</p>
          {/* one tap first: a wallet with a published "open this page" link, then the apps that can only be opened */}
          {handoffs.map((w) => (
            <a key={w.name} href={w.link(window.location.href)} data-handoff={w.name}
              className="flex min-h-[48px] items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 text-[14px] font-semibold text-white hover:border-white/20">
              <Wallet size={16} className="text-mut" /> <span className="min-w-0 flex-1">Open in {w.name}</span> <ExternalLink size={12} className="text-mut" />
            </a>
          ))}
          {appOpensFor(target).map((w) => <AppOpenRow key={w.name} name={w.name} scheme={w.scheme} />)}
          {target === "starknet" && (
            <p className="rounded-xl border border-white/[0.07] px-3 py-2.5 text-[13px] leading-relaxed text-mut">
              <b className="text-fg">Braavos</b> or <b className="text-fg">Ready (Argent)</b>: open the app, go to its browser tab and paste this page&apos;s link.
            </p>
          )}
          <CopyLinkRow />
        </section>
      )}
      {none && !isMobile && (
        <div className="flex items-start gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[13px] leading-snug text-mut">
          <Info size={14} className="mt-0.5 shrink-0 text-warn" />
          <span className="min-w-0 flex-1">No wallet found in this browser. Install one under <b className="text-fg">More wallets</b>, unlock it, then{" "}
            <button type="button" onClick={rescan} className="font-semibold text-acc hover:underline">look again</button>.{web.length > 0 ? " Or use WalletConnect with a phone wallet." : ""}</span>
        </div>
      )}

      {/* no wallet in the browser: WalletConnect is the way in, shown. With one installed it waits under More wallets. */}
      {none && web.length > 0 && (
        <section className="space-y-1.5" aria-label="Web wallets">
          {web.map((g) => <GroupRow key={g.id} g={g} hub={hub} filter={filter} prefer={prefer} busy={busy} open={picking === g.id} onOpen={(v) => setPicking(v ? g.id : null)} />)}
        </section>
      )}

      {anyConnected(hub) && missing.length > 0 && !filter && (
        <section className="space-y-1.5">
          <div className="label px-1">Connect another network</div>
          <div className="flex flex-wrap gap-1.5">
            {missing.map((n) => (
              <button key={n} type="button" onClick={() => setSheet({ filter: n })}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.02] py-1 pl-1.5 pr-2.5 text-[12px] font-semibold text-fg transition hover:border-white/25">
                <ChainLogo bare chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={14} /> {NETWORK_META[n].label}
              </button>
            ))}
          </div>
        </section>
      )}

      {((!none && web.length > 0) || (!isMobile && toGet.length > 0) || (!none && !isMobile)) && (
        <details className="rounded-xl border border-white/[0.06] px-2 py-1.5" data-more-wallets>
          <summary className="cursor-pointer list-none px-1 py-1.5 text-[13px] font-semibold text-mut hover:text-fg">More wallets ▾</summary>
          <div className="mt-1 space-y-1.5">
            {!none && web.map((g) => <GroupRow key={g.id} g={g} hub={hub} filter={filter} prefer={prefer} busy={busy} open={picking === g.id} onOpen={(v) => setPicking(v ? g.id : null)} />)}
            {!isMobile && toGet.map((c) => (
              <a key={c.id} href={c.url} target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-[12px] hover:bg-white/[0.04]">
                <span className="min-w-0 flex-1 truncate font-semibold text-fg">{c.name}</span>
                <span className="shrink-0 text-[11px] font-semibold text-acc">Install</span>
                <ExternalLink size={11} className="shrink-0 text-mut" />
              </a>
            ))}
            {!none && !isMobile && (
              <button type="button" onClick={rescan} className="px-1.5 py-1 text-[12px] font-semibold text-mut hover:text-acc">Installed one just now? Look again</button>
            )}
          </div>
        </details>
      )}

      <details className="px-1 text-[12px] text-mut" data-which-chains>
        <summary className="cursor-pointer list-none font-semibold hover:text-fg">Which chains? ▾</summary>
        <p className="mt-1.5 leading-snug">
          {WALLET_CHAINS_NOTE}. One EVM connection covers every EVM chain; Solana, Starknet, Sui and Aptos each connect on their own.
          Connecting shares only your public address; nothing is signed or sent until you confirm a transaction in your wallet.
        </p>
      </details>
    </div>
  );
}

const anyConnected = (hub: HubState) => WALLET_NETS.some((n) => hub.conns[n]);

/** The label of one network choice: EVM spells out how many chains the one connection covers. */
function choiceLabel(g: WalletGroup, n: Network): { title: string; sub: string } {
  if (n !== "evm") return { title: NETWORK_META[n].label, sub: g.entries[n]?.optIn ? "Through an add-on your wallet installs on request" : "" };
  const { count, names } = evmSummary(g.id);
  return { title: "EVM", sub: count > 6 ? `${count} chains: ${names.slice(0, 4).join(", ")}…` : names.join(", ") };
}

function GroupRow({ g, hub, filter, prefer, busy, open, onOpen }: { g: WalletGroup; hub: HubState; filter: Network | null; prefer: Network | null; busy: boolean; open: boolean; onOpen: (v: boolean) => void }) {
  const choices = choicesFor(g, filter, prefer);
  const tap = oneTapNetwork(g, filter, prefer);
  const mine = choices.filter((n) => hub.conns[n]?.brand === g.id);
  const prog = hub.progress?.brand === g.id ? hub.progress : null;
  const running = !!prog && Object.values(prog.steps).some((s) => s?.state === "connecting" || s?.state === "pending");
  const tapDone = !!tap && hub.conns[tap]?.brand === g.id;
  const others = choices.filter((n) => n !== tap);
  const go = () => {
    if (tap) { onOpen(false); void connectOne(g, tap); }
    else onOpen(!open);
  };
  return (
    <div className={clsx("rounded-xl border px-3 py-2.5 transition", prog || open ? "border-acc/40 bg-acc/[0.04]" : "border-white/[0.07] bg-white/[0.02] hover:border-white/15")} data-wallet={g.id}>
      <div className="flex items-center gap-3">
        <WalletIcon src={g.icon} size={32} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold text-white">{g.name}</div>
          <div className="truncate text-[12px] text-mut">
            {g.web ? "Scan a QR code with a phone wallet" : tap ? `Connects ${tap === "evm" ? "EVM (every EVM chain)" : NETWORK_META[tap].label}` : choices.length ? "Pick a network" : "Installed, locked"}
          </div>
        </div>
        {tapDone ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-up"><Check size={13} /> Connected</span>
        ) : choices.length === 0 ? (
          <button type="button" onClick={rescan} className="btn-ghost btn-sm shrink-0 !min-h-9 !px-3 !text-[12px]" title={`${g.name} is installed but has not offered an account yet. Unlock it, then look again.`}>Unlock, then retry</button>
        ) : (
          <button type="button" disabled={busy} onClick={go} aria-expanded={!tap ? open : undefined}
            className="btn-primary btn-sm shrink-0 !min-h-9 !px-4 !text-[13px]" aria-label={`Connect ${g.name}`}>
            {running ? <Spinner size={12} /> : null}
            {running ? "Approve…" : !tap && open ? "Choose" : mine.length ? "Reconnect" : "Connect"}
          </button>
        )}
      </div>
      {tap && others.length > 0 && !prog && !open && (
        <button type="button" onClick={() => onOpen(true)} className="mt-1 pl-[44px] text-[11px] font-semibold text-mut hover:text-acc">Another network ▾</button>
      )}
      {open && (tap ? others.length > 0 : choices.length > 1) && !prog && (
        <div className="mt-2 border-t border-white/[0.06] pt-2" role="group" aria-label={`Choose one network for ${g.name}`}>
          <ul className="space-y-1">
            {(tap ? others : choices).map((n) => {
              const l = choiceLabel(g, n);
              const held = hub.conns[n];
              return (
                <li key={n}>
                  <button type="button" disabled={busy} onClick={() => { onOpen(false); void connectOne(g, n); }}
                    className="flex w-full items-center gap-2.5 rounded-lg border border-white/[0.06] px-2 py-2 text-left transition hover:border-acc/50 hover:bg-white/[0.03]" data-network={n}>
                    <ChainLogo bare chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={18} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-semibold text-white">{l.title}</span>
                      {l.sub && <span className="block truncate text-[11px] text-mut">{l.sub}</span>}
                    </span>
                    {held && <span className="shrink-0 text-[11px] text-mut">{held.brand === g.id ? "connected" : `now ${held.name}`}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {prog && (
        <ul className="mt-2 space-y-1 border-t border-white/[0.06] pt-2">
          {(Object.keys(prog.steps) as Network[]).map((n) => {
            const st = prog.steps[n]!;
            return (
              <li key={n} className="flex items-start gap-2 text-[12px]">
                <ChainLogo bare chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={14} />
                <span className={clsx("min-w-0 flex-1 leading-snug", st.state === "done" ? "text-up" : st.state === "failed" ? "text-danger" : st.state === "skipped" ? "text-warn" : st.state === "connecting" ? "text-acc" : "text-mut")} role={st.state === "failed" || st.state === "skipped" ? "alert" : undefined}>
                  {st.state === "connecting" && <Spinner size={10} />} {st.error && (st.state === "failed" || st.state === "skipped") ? st.error : STEP_TEXT[st.state]}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** One tap: copy this page's link, then open the wallet app (its scheme opens the app only; the link is pasted there). */
function AppOpenRow({ name, scheme }: { name: string; scheme: string }) {
  const [done, setDone] = useState(false);
  const open = () => {
    const leave = () => { setDone(true); window.location.href = scheme; };
    const copy = navigator.clipboard?.writeText(window.location.href);
    if (copy) copy.then(leave, leave); else leave();
  };
  return (
    <button type="button" onClick={open} data-app-open={name}
      className="flex min-h-[48px] w-full items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 text-left text-[14px] font-semibold text-white hover:border-white/20">
      <Wallet size={16} className="text-mut" />
      <span className="min-w-0 flex-1">{done ? `Link copied. Paste it in ${name}'s browser tab` : `Copy link and open ${name}`}</span>
      <ExternalLink size={12} className="text-mut" />
    </button>
  );
}

function CopyLinkRow() {
  const [done, setDone] = useState("");
  return (
    <button type="button" className="flex min-h-[44px] w-full items-center gap-2 rounded-xl px-2 py-2 text-left text-[13px] font-semibold hover:bg-white/[0.05]"
      onClick={() => navigator.clipboard?.writeText(window.location.href).then(() => setDone("Copied - paste it in your wallet's browser"), () => setDone("Copy the address bar by hand"))}>
      <Copy size={13} className="text-mut" /> {done || "Other wallet - copy this link"}
    </button>
  );
}

// ── Account ──────────────────────────────────────────────────────────────────────────────
function AccountView({ hub, starkpad }: { hub: HubState; starkpad: boolean }) {
  // On STARKPad, Starknet leads; everywhere else the connect order.
  const order = starkpad ? walletNetworksOnly(["starknet", ...NETWORKS.filter((n) => n !== "starknet")] as Network[]) : [...WALLET_NETS];
  const nets = order.filter((n) => hub.conns[n]);
  const restoring = order.filter((n) => !hub.conns[n] && hub.restoring.includes(n));
  const values = hub.values?.nets ?? {};
  let usdSum = 0, read = 0, pending = 0;
  for (const n of nets) { const v = values[n]; if (!v) pending++; else if (typeof v.usd === "number") { usdSum += v.usd; read++; } }
  const unreadCount = nets.length - read - pending;
  const total = { usd: usdSum, read, pending, unread: unreadCount, none: read === 0 };
  const [copied, setCopied] = useState<Network | null>(null);
  // The STARKPad account shows under the wallet that opens it (one address per wallet, owner 2026-12-10): its own
  // Starknet row would show the same address twice, so it is left out while it is the page's Starknet wallet.
  const { conn: snConn } = useStarknetWallet();
  const snVirtual = snConn?.wallet.id === VIRTUAL_WALLET_ID;
  const [spHere, setSpHere] = useState(false);
  useEffect(() => setSpHere(starkpad && isVirtualHost(window.location.host)), [starkpad]);
  const missing = WALLET_NETS.filter((n) => !hub.conns[n] && !hub.restoring.includes(n));

  return (
    <div className="space-y-3">
      <div className="rounded-2xl border border-white/[0.07] bg-white/[0.025] px-4 py-3">
        <div className="label">Total value</div>
        <div className="num mt-0.5 text-2xl font-semibold text-white">
          {total.none ? <span className="text-mut" title={total.pending ? "Reading balances…" : "No balance could be read right now"}>{total.pending ? "…" : "-"}</span> : fmtUsd(total.usd)}
        </div>
        <div className="mt-0.5 text-[11px] text-mut">
          {nets.length} network{nets.length === 1 ? "" : "s"} connected{total.pending ? ` · reading ${total.pending}…` : ""}{total.unread ? ` · ${total.unread} could not be read` : ""} · mainnet balances
        </div>
      </div>

      {!starkpad && nets.includes("evm") && <PnlSummary onNavigate={closeWalletSheet} />}

      <ul className="space-y-1.5">
        {nets.filter((n) => !(n === "starknet" && snVirtual && spHere)).map((n) => {
          const c = hub.conns[n]!;
          const v = values[n];
          return (
            <li key={n} className="rounded-xl border border-white/[0.06] bg-white/[0.015] px-2.5 py-2">
              <div className="flex items-center gap-2.5">
                <ChainLogo chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={18} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-white">
                    {NETWORK_META[n].label}
                    <span className="flex min-w-0 items-center gap-1 truncate text-[11px] font-medium text-mut"><WalletIcon src={c.icon} size={12} /> {c.name}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="num text-[12px] text-mut" title={c.address}>{shortAddress(c.address)}</span>
                    <button type="button" aria-label={`Copy ${NETWORK_META[n].label} address`} className="text-mut hover:text-acc"
                      onClick={() => navigator.clipboard?.writeText(c.address).then(() => { setCopied(n); setTimeout(() => setCopied(null), 1200); }, () => {})}>
                      {copied === n ? <Check size={12} className="text-up" /> : <Copy size={12} />}
                    </button>
                    {EXPLORER[n] && <a href={EXPLORER[n]!(c.address)} target="_blank" rel="noreferrer" aria-label="View on explorer" className="text-mut hover:text-acc"><ExternalLink size={11} /></a>}
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="num text-[13px] font-semibold text-white" title={v?.unread ? `Not read: ${v.unread}` : v?.detail}>
                    {!v ? "…" : typeof v.usd === "number" ? fmtUsd(v.usd) : "-"}
                  </div>
                  <div className="flex justify-end gap-2.5">
                    <button type="button" onClick={() => setSheet({ view: "connect", filter: n })} className="text-[11px] font-semibold text-mut hover:text-acc">Switch wallet</button>
                    <button type="button" onClick={() => void disconnectNet(n)} className="text-[11px] font-semibold text-mut hover:text-danger">Disconnect</button>
                  </div>
                </div>
              </div>
              {n === "evm" && <p className="mt-1.5 pl-[34px] text-[11px] leading-snug text-mut">One connection for every EVM chain. Your wallet switches network when you sign.</p>}
              {spHere && (n === "evm" || n === "solana") && <div className="mt-2" data-sp-under={n}><StarkpadAccountCard kind={n} source={c.address} onClose={closeWalletSheet} /></div>}
            </li>
          );
        })}
        {starkpad && hub.conns.solana && !hub.conns.starknet && <LinkedSolanaRow solana={hub.conns.solana.address} />}
        {restoring.map((n) => (
          <li key={n} className="flex items-center gap-2.5 rounded-xl border border-white/[0.06] px-2.5 py-2 text-[12px] text-mut">
            <ChainLogo chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={18} /> {NETWORK_META[n].label} <Spinner size={11} /> Reconnecting…
          </li>
        ))}
      </ul>

      {missing.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 px-1">
            <div className="label min-w-0 flex-1">Connect another network</div>
            <button type="button" onClick={() => setSheet({ view: "connect", filter: null })} className="text-[11px] font-semibold text-acc hover:underline">Choose wallet</button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {missing.map((n) => (
              <button key={n} type="button" onClick={() => setSheet({ view: "connect", filter: n })}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.02] py-1 pl-1.5 pr-2.5 text-[12px] font-semibold text-fg transition hover:border-white/25">
                <ChainLogo bare chainKey={NETWORK_META[n].logoKey} label={NETWORK_META[n].label} size={14} /> {NETWORK_META[n].label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        <Link href={starkpad ? "/starknet#portfolio" : "/portfolio"} onClick={closeWalletSheet} className="btn-ghost btn-sm flex-1 !text-[12px]">Portfolio</Link>
        <button type="button" onClick={() => void disconnectAll()} className="btn-ghost btn-sm flex-1 !text-[12px] text-danger">Disconnect all</button>
      </div>
      <p className="px-1 text-[11px] leading-snug text-mut" data-disconnect-funds>Disconnecting only signs you out here: your funds stay in your wallets and accounts. A STARKPad account is locked too; sign in with the same wallet to open it again.</p>
      <p className="px-1 text-[11px] leading-snug text-mut">Values: native coins on each network{nets.includes("starknet") ? ", plus core tokens and launches on Starknet" : ""}. Token holdings are on Portfolio.</p>
    </div>
  );
}
