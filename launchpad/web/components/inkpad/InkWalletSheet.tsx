"use client";
// INK Launcher's wallet window: pick a wallet, then your wallet. The same wallets, detection and connect path as the
// shared window (lib/client/wallets/*), in INK's own look and with nothing on it but Ink. One EVM connection serves Ink and
// every chain the bridge reaches. A wallet that cannot add Ink says so and is never picked for the visitor.
// Opened by components/wallet/WalletHost.tsx on INK Launcher's pages (patches/web-zzzz-ink-wallet.patch).
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { ArrowRight, Check, Close, Copy, ExternalLink, Refresh } from "@/components/icons";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { cancelConnect, checkStillConnected, connectOne, disconnectNet, discoverAll, rescan } from "@/lib/client/wallets/adapters";
import { autoPick, choicesFor, handoffsFor, NO_ANSWER_HINT_MS } from "@/lib/client/wallets/connectFlow";
import { CATALOG, evmCovers, shortAddress, walletBrand, type Network, type WalletGroup } from "@/lib/client/wallets/core";
import { closeWalletSheet, setSheet, type HubState } from "@/lib/client/wallets/hub";
import { useHub, useWalletGroups } from "@/lib/client/wallets/useWallets";
import { fmtUsdCompact } from "@/lib/format";
import { mountWet } from "@/lib/inkpad/motion/ui";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { inkPortfolioRows, inkPrices, type InkWallet } from "@/lib/inkpad/portfolio";
import { INKPAD } from "@/lib/inkpad/site";
import { UNREAD_QUOTE_USD } from "@/lib/unread";
import { walletChainNames } from "@/lib/walletChains";
import { inkAddressUrl, inkChain } from "./inkChain";
import { InkIcon, InkSolid } from "./InkStage";
import { useInkTokens } from "./InkToken";

const NET: Network = "evm";
type Conn = NonNullable<HubState["conns"][Network]>;
/** Can this wallet sign on Ink? (Some know a fixed list of chains and cannot add one.) */
const onInk = (brand: string) => evmCovers(brand, INKPAD.chainId);
/** The wallets worth getting for Ink, the best known first. */
const GET = ["metamask", "rabby", "okx", "coinbase", "trust", "bitget"];

/** The logos of the wallets this window can name before one has shown its own picture (public/ink-icons/wallets). */
const LOGOS = new Set(["metamask", "okx", "trust", "coinbase", "rabby", "bitget", "phantom", "rainbow", "zerion", "backpack", "walletconnect"]);
const logoOf = (brand: string) => (LOGOS.has(brand) ? withBase(`/ink-icons/wallets/${brand}.webp`) : undefined);

/** A wallet's own picture, or its first letter. */
function Face({ src, name, size = 44 }: { src?: string; name: string; size?: number }) {
  const [bad, setBad] = useState(false);
  const box = { width: size, height: size };
  // eslint-disable-next-line @next/next/no-img-element
  if (src && !bad) return <img src={src} alt="" width={size} height={size} className="lq-wal-face" style={box} onError={() => setBad(true)} />;
  return <span aria-hidden className="lq-wal-face lq-wal-mono" style={{ ...box, fontSize: size * 0.46 }}>{name.slice(0, 1)}</span>;
}

export function InkWalletSheet() {
  const hub = useHub();
  const conn = hub.conns[NET];
  const account = hub.sheet.view === "account" && !!conn;
  // What an earlier connect left behind (its tick, its error) is not this window's: after one, Switch wallet and Disconnect
  // showed "Connected" and no wallet to pick.
  const [old] = useState(() => (/connecting|pending/.test(hub.progress?.steps[NET]?.state ?? "") ? null : hub.progress));
  const flow = hub.progress === old ? null : hub.progress, landed = flow?.steps[NET]?.state === "done";
  const panel = useRef<HTMLDivElement>(null);
  // where it opened, it stays: the header's own button opens it under itself, any other button in the middle
  const [at] = useState(account ? "right" : "mid");
  // wallets that arrive late are looked for while it is open; a wallet locked elsewhere is asked again
  useEffect(() => discoverAll(), []);
  useEffect(() => { checkStillConnected(); }, []);
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const prev = document.activeElement as HTMLElement | null;
    el.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return closeWalletSheet();
      if (e.key !== "Tab") return;
      const all = [...el.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), summary")].filter((x) => x.offsetParent !== null);
      const edge = e.shiftKey ? all[0] : all[all.length - 1];
      if (all.length && (document.activeElement === edge || !el.contains(document.activeElement) || (e.shiftKey && document.activeElement === el))) { e.preventDefault(); (e.shiftKey ? all[all.length - 1] : all[0]).focus(); }
    };
    document.addEventListener("keydown", key);
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    const wet = mountWet(el);
    return () => { wet(); document.removeEventListener("keydown", key); document.body.style.overflow = overflow; prev?.focus?.({ preventScroll: true }); };
  }, []);
  // phones: pulled down by its top, it goes
  const pull = useRef<{ y: number; d: number } | null>(null);
  const drag = {
    onTouchStart: (e: React.TouchEvent) => { pull.current = { y: e.touches[0].clientY, d: 0 }; },
    onTouchMove: (e: React.TouchEvent) => { const p = pull.current, el = panel.current; if (!p || !el) return; p.d = Math.max(0, e.touches[0].clientY - p.y); el.style.transition = "none"; el.style.translate = `0 ${p.d}px`; },
    onTouchEnd: () => { const p = pull.current, el = panel.current; pull.current = null; if (!p || !el) return; el.style.transition = ""; if (p.d > 90) closeWalletSheet(); else el.style.translate = ""; },
  };
  const title = account ? "Your wallet" : landed ? "Connected" : conn ? "Switch wallet" : "Connect a wallet";
  return (
    <div className="lq lq-wal" data-wallet-sheet data-ink-wallet-sheet={account ? "account" : "connect"}>
      <div className="lq-wal-veil" onClick={closeWalletSheet} aria-hidden />
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="lq-wal-in" data-at={at}>
        <div className="lq-wal-top f-lit" data-wet="4" {...drag}>
          <i className="lq-wal-grip" aria-hidden />
          <InkSolid key={account ? "a" : "c"} name={account ? "ether" : "wallet"} eager />
          <button type="button" onClick={closeWalletSheet} aria-label="Close" className="lq-wal-x"><Close size={17} /></button>
          {account ? <Sum conn={conn} /> : (
            <>
              <h2 className="lq-h3">{title}</h2>
              {conn && !landed ? <button type="button" onClick={() => setSheet({ view: "account", filter: null })} className="lq-wal-back">Back to {shortAddress(conn.address)}</button> : <span className="lq-wal-for">{INKPAD.name}</span>}
            </>
          )}
        </div>
        <div className="lq-wal-body">{account ? <Account conn={conn} hub={hub} /> : <Pick hub={hub} flow={flow} conn={conn} />}</div>
      </div>
    </div>
  );
}

// ── picking a wallet ──
function Pick({ hub, flow, conn }: { hub: HubState; flow: HubState["progress"]; conn?: Conn }) {
  const groups = useWalletGroups() as readonly WalletGroup[];
  const last = !conn && !hub.restoring.includes(NET) ? hub.remembered[NET] : undefined;
  // an installed wallet that offers nothing yet is locked: it is listed, so its owner knows it was seen
  const list = groups.filter((g) => (g.networks.length ? choicesFor(g, NET, NET).length > 0 : !g.web));
  const rank = (g: WalletGroup) => (last?.brand === g.id ? 0 : onInk(g.id) ? 1 : 2);
  const here = list.filter((g) => !g.web).sort((a, b) => rank(a) - rank(b)), web = list.filter((g) => g.web);
  const step = flow?.steps[NET], asked = flow ? groups.find((g) => g.id === flow.brand) : undefined;
  const waiting = !!asked && (step?.state === "connecting" || step?.state === "pending" || step?.state === "done");

  // From a Connect button, with exactly one wallet here that works on Ink: it is asked at once, no list. One that arrives
  // late is waited for 2.5 s.
  const auto = !!hub.sheet.auto;
  const pick = auto && !waiting && !conn ? autoPick(groups.filter((g) => onInk(g.id)), NET, NET) : null;
  useEffect(() => {
    if (!auto) return;
    if (pick) { setSheet({ auto: false }); void connectOne(pick.g, pick.net); return; }
    const t = setTimeout(() => setSheet({ auto: false }), 2500);
    return () => clearTimeout(t);
  }, [auto, pick]);
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    setQuiet(false);
    if (!waiting) return;
    const t = setTimeout(() => setQuiet(true), NO_ANSWER_HINT_MS);
    return () => clearTimeout(t);
  }, [waiting]);

  if (waiting && asked) {
    const done = step?.state === "done";
    return (
      <div className="lq-wal-wait" role="status" data-done={done ? "" : undefined}>
        <span className="lq-wal-rings"><Face src={asked.icon || logoOf(asked.id)} name={asked.name} size={76} />{done ? <span className="lq-wal-ok"><Check size={20} /></span> : null}</span>
        <b>{done ? (conn ? shortAddress(conn.address) : "Connected") : asked.web ? "Scan the code with your phone" : `Approve in ${asked.name}`}</b>
        {quiet && !done ? <p>No answer yet. Open {asked.name}: it may be locked, or behind this window.</p> : null}
        {done ? null : <button type="button" onClick={cancelConnect} className="btn-ghost min-h-[46px] px-6 text-[14.5px] font-bold">Start over</button>}
      </div>
    );
  }

  const phone = typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const known = new Set(groups.map((g) => g.id));
  const get = GET.flatMap((id) => { const c = CATALOG.find((x) => x.id === id); return c && !known.has(id) && onInk(id) ? [c] : []; });
  const Get = () => <div className="lq-wal-get">{get.map((c) => <a key={c.id} href={c.url} target="_blank" rel="noreferrer" aria-label={`Get ${c.name}`}><Face src={logoOf(c.id)} name={c.name} size={30} /><span>{c.name.replace(/ Wallet$/, "")}</span><ExternalLink size={13} /></a>)}</div>;
  const Again = ({ text }: { text: string }) => <button type="button" onClick={rescan} className="lq-wal-line"><Refresh size={16} />{text}</button>;
  return (
    <>
      {here.length ? <ul aria-label="Wallets in this browser">{here.map((g) => <Row key={g.id} g={g} hub={hub} flow={flow} last={last?.brand === g.id ? last.address : ""} />)}</ul> : null}
      {!here.length && phone ? (
        <ul aria-label="Open in a wallet app">
          {handoffsFor(NET).filter((w) => onInk(walletBrand(w.name))).map((w) => (
            <li key={w.name}><a href={w.link(window.location.href)} data-handoff={w.name} className="lq-wal-row"><Face src={logoOf(walletBrand(w.name))} name={w.name} /><span><b>{w.name}</b><small>Open this page in the app</small></span><i aria-hidden><ArrowRight size={18} /></i></a></li>
          ))}
        </ul>
      ) : null}
      {!here.length && !phone ? <><p className="lq-wal-none">No wallet in this browser. Get one, unlock it, then look again.</p><Get /></> : null}
      {web.length ? <ul>{web.map((g) => <Row key={g.id} g={g} hub={hub} flow={flow} last={last?.brand === g.id ? last.address : ""} />)}</ul> : null}
      {!here.length ? (phone ? <CopyLink /> : <Again text="Look again" />) : null}
      {conn ? <p className="lq-wal-small">Another account in {conn.name}? Pick it in {conn.name} itself.</p> : null}
      {here.length && !phone && get.length ? (
        <details className="lq-wal-more" data-more-wallets><summary>Get another wallet <span aria-hidden>&#9662;</span></summary><Get /><Again text="Installed one just now? Look again" /></details>
      ) : null}
      <p className="lq-wal-small" data-which-chains>For {walletChainNames()}. Connecting only shares your address.</p>
    </>
  );
}

function Row({ g, hub, flow, last }: { g: WalletGroup; hub: HubState; flow: HubState["progress"]; last: string }) {
  const locked = !choicesFor(g, NET, NET).length, mine = hub.conns[NET]?.brand === g.id;
  const step = flow?.brand === g.id ? flow.steps[NET] : undefined;
  const sub = mine ? "Connected" : locked ? "Locked. Unlock it, then try again" : !onInk(g.id) ? `Does not work on ${INKPAD.chainLabel}` : last ? `Last time ${shortAddress(last)}` : g.web ? "Scan a code with your phone" : "In this browser";
  return (
    <li data-wallet={g.id}>
      <button type="button" disabled={mine} aria-label={mine ? `${g.name}, connected` : `Connect ${g.name}`} onClick={() => (locked ? rescan() : void connectOne(g, NET))} className="lq-wal-row">
        <Face src={g.icon || logoOf(g.id)} name={g.name} />
        <span><b>{g.name}</b><small className={clsx(!onInk(g.id) && "text-warn")}>{sub}</small></span>
        {mine ? <Check size={20} className="text-up" /> : <em>{locked ? "Retry" : "Connect"}</em>}
      </button>
      {step?.error ? <p role="alert" className="lq-wal-err">{step.error}</p> : null}
    </li>
  );
}

function CopyLink() {
  const [said, setSaid] = useState("");
  return (
    <button type="button" className="lq-wal-line" onClick={() => navigator.clipboard?.writeText(window.location.href).then(() => setSaid("Copied. Paste it in your wallet's browser"), () => setSaid("Copy it from the address bar"))}>
      <Copy size={16} />{said || "Another wallet: copy this link"}
    </button>
  );
}

// ── the connected wallet ──
/** What it holds on Ink: the wallet read and the token feed the Portfolio page uses, so the two always say the same. */
function useHeld(address: string) {
  const { data, error } = usePoll<InkWallet>(withBase(`/api/wallet?chain=${encodeURIComponent(INKPAD.chainKey)}&address=${address}`), { every: 20_000 });
  const { tokens: feed } = useInkTokens();
  const prices = useMemo(() => inkPrices(feed ?? [], UNREAD_QUOTE_USD), [feed]);
  return { held: data ? inkPortfolioRows(data, prices) : null, error: !!error };
}

function Sum({ conn }: { conn: Conn }) {
  const { held, error } = useHeld(conn.address);
  const [copied, setCopied] = useState(false);
  const total = held && held.ethUsd !== null && held.tokensUsd !== null ? fmtUsdCompact(held.ethUsd + held.tokensUsd) : held || error ? "-" : "";
  return (
    <>
      <span className="lq-wal-who"><Face src={conn.icon || logoOf(conn.brand)} name={conn.name} size={26} />{conn.name}</span>
      {total ? <div key={total} className="lq-num lq-roll lq-wal-sum" data-ink-wallet-total>{total}</div> : <div className="skeleton my-[5px] h-[36px] w-[132px] !rounded-[14px]" />}
      <div className="lq-wal-eth">{held ? held.eth.replace(" (incl. wrapped)", "") : error ? "-" : "…"} on {INKPAD.chainLabel}</div>
      <div className="lq-wal-addr">
        <button type="button" aria-label="Copy your address" title={conn.address} onClick={() => navigator.clipboard?.writeText(conn.address).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1400); }, () => {})}>
          {shortAddress(conn.address)}{copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
        <a href={inkAddressUrl(inkChain(), conn.address) || `${INKPAD.explorer}/address/${conn.address}`} target="_blank" rel="noreferrer" aria-label="Your wallet on Ink's explorer"><ExternalLink size={15} /></a>
      </div>
    </>
  );
}

function Account({ conn, hub }: { conn: Conn; hub: HubState }) {
  const { held } = useHeld(conn.address);
  const all = hub.values?.nets[NET];
  const go: { href: string; icon: SolidName; name: string; sub: string; title?: string }[] = [
    { href: "/ink/portfolio", icon: "wallet", name: "Portfolio", sub: held && !held.unreadHoldings ? `${held.rows.length} token${held.rows.length === 1 ? "" : "s"}${held.tokensUsd === null ? "" : ` · ${fmtUsdCompact(held.tokensUsd)}`}` : "Your tokens" },
    { href: "/ink/bridge", icon: "bridge", name: "Bridge", sub: typeof all?.usd === "number" ? `${fmtUsdCompact(all.usd)} in coins on all chains` : `Bring ETH to ${INKPAD.chainLabel}`, title: all?.detail },
  ];
  return (
    <>
      <ul>
        {go.map((x) => (
          <li key={x.href}><Link href={x.href} prefetch={false} onClick={closeWalletSheet} title={x.title} className="lq-wal-row"><InkIcon name={x.icon} size={46} /><span><b>{x.name}</b><small>{x.sub}</small></span><i aria-hidden><ArrowRight size={18} /></i></Link></li>
        ))}
        <li><button type="button" onClick={() => setSheet({ view: "connect", filter: NET, auto: false })} className="lq-wal-row"><InkIcon name="key" size={46} /><span><b>Switch wallet</b><small>Now {conn.name}</small></span><i aria-hidden><ArrowRight size={18} /></i></button></li>
      </ul>
      <button type="button" onClick={() => void disconnectNet(NET)} className="btn-ghost min-h-[50px] w-full text-[15px] font-bold">Disconnect</button>
      <p className="lq-wal-small" data-disconnect-funds>Your funds stay in your wallet.</p>
    </>
  );
}
