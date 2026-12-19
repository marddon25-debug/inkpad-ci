"use client";
import { LanguagePicker } from "@/components/LanguagePicker";
import { T as Tr } from "@/lib/i18n/client";
import { daoChainKeys } from "@/lib/dao/config";
import Link from "next/link";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { usePathname, useRouter } from "next/navigation";
import { warmRoute } from "@/lib/client/warmRoute";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { m } from "framer-motion";
import clsx from "clsx";
import { BRAND } from "@/lib/format";
import { useChain } from "./ChainProvider";
import { NEAR_LIVE, STELLAR_LIVE, isDeployed } from "@/lib/chains";
import { TON_LIVE } from "@/lib/ton/config";
import { ARC_ONLY, isLaunchChain } from "@/lib/arcOnly";
import { isWalletChain } from "@/lib/walletChains";
import { NetworkSwitch } from "./NetworkSwitch";
import { WalletButton } from "./wallet/WalletButton";
import { ArcMark, CaretDown, Menu, Close, Check } from "./icons";
import { StarkpadMark } from "./starknet/CurveChart";
import { useStarkpadActive } from "./starknet/StarkpadTheme";
import { useOffStarkpad } from "./starknet/useOffStarkpad";
import { useStocksBHere } from "./starknet/stocks/here";
import { ChainLogo } from "./ChainLogo";
import { ChainStatusChip } from "./ChainStatusChip";
import { DEFAULT_THEME, THEMES, useTheme } from "./ThemeProvider";
import { usePopupMenu } from "./usePopupMenu";
import { STARKNET_LIVE } from "@/lib/starknet/deployments";
import { UnipadMark, UnipadName, useUnipadHost } from "./UnipadSite";
import { ElyspadMark, ElyspadName } from "./ElyspadSite";
import { isElyspadHost } from "@/lib/site";
import { SearchButton } from "./SearchPalette";
import { seesDeployerTools, useViewerRole } from "@/lib/client/viewerRole";
import { BINARY_MARKETS_ENABLED } from "@/lib/binary/config";

/** Close a popover on an outside press or Escape.
 *  This replaces the full-screen click-catcher divs the menus used to render: the
 *  header sets `backdrop-blur`, which makes it the containing block for its fixed
 *  children, so those catchers only ever covered the header itself and a click on the
 *  page never dismissed anything. A document listener has no such trap, needs no DOM,
 *  and gets us Escape for free. */
function useDismiss<T extends HTMLElement>(open: boolean, close: (restoreFocus?: boolean) => void) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(true);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("focusin", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("focusin", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

/** Where a global network chooser is actively unhelpful.
 *
 *  The bridge picks its own source and destination per transfer, so a "current network"
 *  sitting beside it invites someone to set one that has nothing to do with what they are
 *  about to sign. That was the reason the switcher was disabled everywhere behind an env
 *  flag - and the reason was right about the bridge and wrong about the other nineteen
 *  pages. With four chains served and Robinhood carrying ~90 tokenized equities, there was
 *  no way at all to change chains: the flag was unset in production, so the control simply
 *  did not exist, and /chains (the only other route in) was itself unlinked until today.
 *
 *  So: on by default, suppressed exactly where it misleads. */
// STARKPad: the same five destinations as the other sites, the rest behind its own More.
const STARKPAD_LINKS: NavLink[] = [
  { href: "/starknet#board", label: "Discover" },
  { href: "/starknet#launch", label: "Launch" },
  { href: "/starknet#trade", label: "Trade" },
  { href: "/starknet#bridge", label: "Bridge" },
  { href: "/starknet#portfolio", label: "Portfolio" },
];
// Owner 2026-12-19: where Stocks is open it leads the header on every STARKPad page, and it is the home page's own tab.
const STARKPAD_LINKS_STOCKS: NavLink[] = [{ href: "/starknet#stocks", label: "Stocks" }, ...STARKPAD_LINKS];
const STARKPAD_MORE: NavSection[] = [
  {
    title: "STARKPad",
    links: [
      { href: "/starknet#tools", label: "Tools" },
      { href: "/terminal/0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d?chain=starknet", label: "Terminal" },
      { href: "/starknet/docs", label: "Docs and contracts" },
      { href: "/starknet/whitepaper", label: "Whitepaper" },
      { href: "/starknet/terms", label: "Terms and risks" },
    ],
  },
];

/** THE MAIN FLOW NEEDS NO NETWORK CHOSEN FIRST. Discover lists every network, a token page opens
 *  on its own network, Launch starts with "Pick a network", Swap picks one in the page, the
 *  bridge picks per transfer, the portfolio shows them all. A global "current network" beside
 *  those only invites setting one unrelated to what is about to be signed, so the switcher is
 *  off on them and stays on the chain-scoped tools behind More (leaderboard, lock proofs, DAO,
 *  owner...), which still read one chain at a time. Prefix match: "/token" covers every token. */
const NO_CHAIN_SWITCHER_ON = new Set(["/", "/create", "/swap", "/bridge", "/portfolio", "/token", "/board", "/chains", "/chain", "/unipad", "/near", "/stellar", "/ton", "/terminal", "/u"]);
const switcherOff = (path: string) => [...NO_CHAIN_SWITCHER_ON].some((p) => path === p || (p !== "/" && path.startsWith(`${p}/`)));

/** On UniPad's own domains (pad.club, pad.cc): UniPad only, no STARKPad links (STARKPad is starkpad.fun).
 *  False on the server and the first client render, so hydration matches. */
const noSub = () => () => {};
function usePadHost() {
  return useSyncExternalStore(noSub, () => /(^|\.)pad\.(cc|club)$/i.test(window.location.hostname), () => false);
}

function ChainSwitcher() {
  const { chain, cfg, chains: allChains, pickChain } = useChain();
  // ARC-ONLY: the header switcher lists only Arc (the bridge still signs on every chain via wagmi).
  // And only chains the wallet allowlist offers (lib/walletChains.ts).
  const chains = (ARC_ONLY ? allChains.filter(isLaunchChain) : allChains).filter((c) => isWalletChain(c.key));
  const padHost = usePadHost();
  const menu = usePopupMenu();
  const { open } = menu;
  return (
    <div className="relative" ref={menu.rootRef} onKeyDown={menu.onMenuKeyDown}>
      <button
        ref={menu.triggerRef}
        type="button"
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu.id : undefined}
        aria-label={`Network: ${cfg.label}`}
        className="nav-control flex h-10 shrink-0 items-center gap-1.5 px-2.5 text-xs font-semibold transition-colors hover:border-white/20"
      >
        <ChainLogo chainKey={chain} color={cfg.color} size={16} />
        {/* md, not lg. At 1024 and below this collapsed to a bare icon, and "which chain am
            I on" is the single most important piece of context on a multichain launchpad. */}
        <span className="hidden max-w-[6rem] truncate md:inline">{cfg.label}</span>
        {/* No pulsing dot here. It was decorative - the chain's own mark and name already say
            which network this is - and it cost ~18px, which was exactly the overflow that
            pushed "Connect wallet" off the right edge once the switcher came back. The dot
            that carries meaning is the one in the dropdown marking the ACTIVE row. */}
        <CaretDown size={14} className={clsx("text-mut transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <m.div
          id={menu.id}
          role="menu"
          aria-label="Network"
          initial={{ opacity: 0, y: -6, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          className="popover-panel absolute right-0 z-30 mt-2 max-h-[70vh] w-[min(19rem,calc(100vw-1.5rem))] overflow-y-auto p-1.5 text-xs"
        >
          <div className="px-2 pb-1 pt-1 label">Network</div>
          {/* Live chains first; a chain whose pad is not deployed shows as Coming soon and cannot be picked. */}
          {[...chains.filter(isDeployed), ...chains.filter((c) => !isDeployed(c))].map((c) => {
            const soon = !isDeployed(c);
            return (
            <button
              key={c.key}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={c.key === chain}
              aria-disabled={soon && c.key !== chain ? true : undefined}
              title={soon ? `${c.label}: Coming soon` : `${c.note} · ${c.dex}`}
              onClick={() => {
                if (soon && c.key !== chain) return;
                menu.close(true);
                pickChain(c.key); // Elysium opens elysium.unipad.club, Arc there opens unipad.club (lib/site.ts crossSiteUrl)
              }}
              className={clsx("flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition", c.key === chain ? "bg-white/[0.06]" : soon ? "cursor-not-allowed opacity-60" : "hover:bg-white/[0.03]")}
            >
              <ChainLogo chainKey={c.key} color={c.color} size={18} muted={soon} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 font-semibold">
                  <span className="truncate">{c.label}</span>
                  {soon ? <ChainStatusChip badge="soon" /> : !c.mainnet && <ChainStatusChip badge="testnet" />}
                  {c.key === chain && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-acc" />}
                </span>
                {/* one line, not three: gas token + net. The venue is in the tooltip. */}
                <span className="hint block truncate">{c.note}</span>
              </span>
            </button>
            );
          })}
          {/* Starknet's launchpad is STARKPad, its own app: a link into it, not an app-chain switch. */}
          {(padHost || ARC_ONLY || !isWalletChain("starknet") ? [] : STARKNET_LIVE).map((s) => (
            <Link key={s.key} href={s.href} role="menuitem" tabIndex={-1} title={`${s.label} launches, trading and bridging on ${s.product}`}
              onClick={() => menu.close(false)}
              className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition hover:bg-white/[0.03]">
              <ChainLogo chainKey={s.key} color={s.color} size={18} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 font-semibold"><span className="truncate">{s.label}</span><span className="shrink-0 rounded px-1 py-px text-[9px] font-bold uppercase tracking-wide" style={{ color: s.color, border: `1px solid ${s.color}55` }}>{s.product}</span></span>
                <span className="hint block truncate">{s.note}</span>
              </span>
            </Link>
          ))}
          {/* No "coming soon" list: the switcher shows ONLY chains that are live with deployed
              contracts and a polished front/back end. Undeployed targets are tracked in the
              config, not surfaced here. */}
        </m.div>
      )}
    </div>
  );
}

function ThemeSwitcher() {
  const { theme, setTheme } = useTheme();
  // On UniPad's domains the default theme is UniPad's palette (globals.css), so it carries UniPad's name.
  const unipad = useUnipadHost();
  const themes = unipad ? THEMES.map((t) => (t.id === DEFAULT_THEME ? { ...t, label: "UniPad", hint: "Ink + pink", swatches: ["#FF4FB0", "#5EE9C5"] as [string, string] } : t)) : THEMES;
  const current = themes.find((x) => x.id === theme) ?? themes[0];
  const menu = usePopupMenu();
  const { open } = menu;
  return (
    <div className="relative" ref={menu.rootRef} onKeyDown={menu.onMenuKeyDown}>
      <button
        ref={menu.triggerRef}
        type="button"
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
        aria-label={`Theme: ${current.label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu.id : undefined}
        title={`${current.label} theme`}
        className="nav-control flex h-10 w-10 shrink-0 items-center justify-center transition hover:border-white/20"
      >
        <span className="flex -space-x-1" aria-hidden>
          <span className="h-3.5 w-3.5 rounded-full border-2 border-[#090c12]" style={{ background: current.swatches[0] }} />
          <span className="h-3.5 w-3.5 rounded-full border-2 border-[#090c12]" style={{ background: current.swatches[1] }} />
        </span>
      </button>
      {open && (
        <m.div
          id={menu.id}
          role="menu"
          aria-label="Theme"
          initial={{ opacity: 0, y: -6, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.14 }}
          className="popover-panel absolute right-0 z-30 mt-2 w-56 p-2"
        >
          <div className="eyebrow px-2 pb-2 pt-1">Theme</div>
          {themes.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={theme === t.id}
              onClick={() => { setTheme(t.id); menu.close(true); }}
              className={clsx("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition", theme === t.id ? "bg-white/[0.07]" : "hover:bg-white/[0.035]")}
            >
              <span className="flex -space-x-1">
                <span className="h-5 w-5 rounded-full border-2 border-[#090c12]" style={{ background: t.swatches[0] }} />
                <span className="h-5 w-5 rounded-full border-2 border-[#090c12]" style={{ background: t.swatches[1] }} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-white">
                  {t.label}
                  {t.id === DEFAULT_THEME && <span className="ml-1.5 text-[9px] font-semibold uppercase tracking-wide text-mut">Default</span>}
                </span>
                <span className="block text-[10px] text-mut">{t.hint}</span>
              </span>
              {theme === t.id && <Check size={13} className="theme-accent" />}
            </button>
          ))}
        </m.div>
      )}
    </div>
  );
}

type NavLink = { href: string; label: string; soon?: boolean; owner?: boolean; deployer?: boolean };
type NavSection = { title: string; links: NavLink[] };

// THE HEADER: Discover and Portfolio as plain links, everything else in four short groups (Launch, DeFi, Tools,
// Community), each its own menu, so no single sheet lists thirty pages. Every page of a group also shows the group's
// tabs above it (SectionTabs). nav-coverage.test.mjs pins the shape and that every built page is reachable.
const PRIMARY: NavLink[] = [
  { href: "/", label: "Discover" },
  { href: "/portfolio", label: "Portfolio" },
];

// EVERY BUILT PAGE A VISITOR SHOULD REACH BELONGS IN A GROUP (nav-coverage.test.mjs fails on an orphan). `soon` marks
// a page that is reachable but whose network is not deployed yet ("Coming soon").
const MORE: NavSection[] = [
  {
    title: "Launch",
    links: [
      { href: "/create", label: "Launch a token" },
      { href: "/dev", label: "Pro launch" },
      // owner 2026-10-29: "must be a page too, on the launchpad where devs can use them" - any Arc token, up to 300 wallets
      { href: "/bundle", label: "Bundle" },
      { href: "/simulate", label: "Simulator" },
      { href: "/upcoming", label: "Upcoming" },
      { href: "/chains", label: "All networks" },
      { href: "/starknet", label: "STARKPad (Starknet)" },
      // The UniPad NEAR / Stellar / TON pads: Coming soon until their chain is deployed.
      { href: "/near", label: "NEAR", soon: NEAR_LIVE.length === 0 },
      { href: "/stellar", label: "Stellar", soon: STELLAR_LIVE.length === 0 },
      { href: "/ton", label: "TON", soon: TON_LIVE.length === 0 },
    ],
  },
  {
    title: "DeFi",
    links: [
      { href: "/swap", label: "Swap" },
      { href: "/bridge", label: "Bridge" },
      { href: "/unipool", label: "UniPool" },
      { href: "/otc", label: "OTC desk" },
      { href: "/stocks", label: "Stocks" },
      // Up / Down markets: dark unless NEXT_PUBLIC_BINARY_MARKETS=1 (the page 404s without it)
      ...(BINARY_MARKETS_ENABLED ? [{ href: "/binary", label: "Up / Down" }] : []),
      { href: "/stocks/stake", label: "Stake to earn" },
      { href: "/rh", label: "Robinhood stocks" },
    ],
  },
  {
    title: "Tools",
    links: [
      { href: "/tools", label: "All tools" },
      { href: "/tools?tool=multisender", label: "Multisender" },
      { href: "/tools?tool=locker", label: "Token locker" },
      { href: "/tools?tool=airdrop", label: "Airdrop pool" },
      { href: "/revoke", label: "Revoke approvals" },
      { href: "/copytrade", label: "Copytrade" },
      { href: "/scan", label: "Token scanner" },
      { href: "/board", label: "Live board" },
      // UniPad/Pad: the token terminal IS the real UniPad Terminal (external). STARKPad keeps its
      // own Starknet terminal via STARKPAD_MORE above. An absolute URL renders as a plain anchor.
      { href: "https://terminal.unipad.club", label: "Terminal" },
      { href: "/dapps", label: "Verified dApps" },
    ],
  },
  {
    title: "Community",
    links: [
      { href: "/communities", label: "Communities" },
      { href: "/feed", label: "Feed" },
      ...(ACCOUNTS_ENABLED ? [{ href: "/callouts", label: "Callouts" }] : []),
      { href: "/leaderboard", label: "Leaderboard" },
      { href: "/referrals", label: "Referrals · 20%" },
      { href: "/rewards", label: "Rewards" },
      { href: "/dividends", label: "Dividends" },
      { href: "/dao", label: "DAO" },
      // The platform DAO (staking, governor, fee split); /dao above is the per-token spaces.
      // the platform DAO page, only once a DAO is deployed (until then it is a "not deployed" card)
      ...(daoChainKeys().length ? [{ href: "/governance", label: "Governance" }] : []),
      // Deployer tool: shown to token creators, approved KOLs and the owner only (useViewerRole).
      { href: "/kol", label: "KOL desk", deployer: true },
      { href: "/whitepaper", label: "Whitepaper" },
    ],
  },
  {
    // Shown only to the platform-owner wallet (useOwnerView). The pages themselves still check
    // the signer on every action; hiding the links is only about not cluttering everyone's menu.
    title: "Owner",
    links: [
      { href: "/owner", label: "Owner", owner: true },
      { href: "/admin", label: "Admin", owner: true },
    ],
  },
];

/** The link of `links` that `path` is on: an exact match, else the longest one it sits under (/stocks/arc is Stocks). */
function onHref(path: string, links: NavLink[]): string | null {
  let best: string | null = null;
  for (const l of links) {
    if (!l.href.startsWith("/") || l.href === "/") continue;
    // (a link may carry a query: ElysPad's "/bundle?chain=elysium-mainnet" is the /bundle page)
    const h = l.href.split("?")[0];
    if (path === h) return l.href;
    if (path.startsWith(h + "/") && (!best || h.length > best.split("?")[0].length)) best = l.href;
  }
  return best;
}

// ARC-ONLY: the links in the More sheet that surface a NON-Arc chain. Kept in the MORE source
// arrays (so nav-coverage.test keeps those pages reachable-in-source) but hidden at render time
// when ARC_ONLY is on. The pages themselves still work if hit directly.
const ARC_HIDDEN_MORE = new Set(["/starknet", "/near", "/stellar", "/ton", "/chains", "/upcoming", "/rh"]);

// ElysPad (elyspad.unipad.club): an Elysium site. Arc-only products are not offered there (they would open Arc pages
// under ElysPad's name), and the shared ones open their Elysium version.
const ELYSPAD_HIDDEN = new Set([
  "/dev", "/simulate", "/unipool", "/otc", "/stocks", "/stocks/stake", "/copytrade", "/board", "https://terminal.unipad.club",
  "/dao", "/governance", "/dividends", "/rewards", "/communities", "/tools?tool=locker", "/tools?tool=airdrop",
]);
const ELYSPAD_HREF: Record<string, string> = { "/bundle": "/bundle?chain=elysium-mainnet", "/swap": "/swap/elysium" };
function useElyspadHost() {
  return useSyncExternalStore(noSub, () => isElyspadHost(window.location.hostname), () => false);
}

/** The More sheet's sections for this host and viewer. */
function useMoreSections(stark: boolean): NavSection[] {
  const padHost = usePadHost();
  const elyspad = useElyspadHost();
  const role = useViewerRole();
  const owner = role.owner;
  const deployer = seesDeployerTools(role);
  if (stark) return STARKPAD_MORE;
  return MORE
    .map((sec) => ({ ...sec, links: sec.links.filter((l) => (!l.owner || owner) && (!l.deployer || deployer) && !(padHost && l.href === "/starknet") && !(ARC_ONLY && ARC_HIDDEN_MORE.has(l.href)) && !(elyspad && ELYSPAD_HIDDEN.has(l.href))) }))
    .map((sec) => (elyspad ? { ...sec, links: sec.links.map((l) => (ELYSPAD_HREF[l.href] ? { ...l, href: ELYSPAD_HREF[l.href] } : l)) } : sec))
    .filter((sec) => sec.links.length > 0);
}

/** The "Coming soon" chip beside an entry whose network is not deployed yet (the shared one). */
function SoonTag({ className = "" }: { className?: string }) {
  return <ChainStatusChip badge="soon" className={className} />;
}

/** One header group (Launch, DeFi, Tools, Community): a short single-column menu, lit when you are on one of its pages. */
function GroupMenu({ sec, isOn, onTab }: { sec: NavSection; isOn: (l: NavLink) => boolean; onTab: (l: NavLink) => (e: React.MouseEvent) => void }) {
  const menu = usePopupMenu();
  const { open } = menu;
  const active = sec.links.some((l) => isOn(l));
  return (
    <div className="relative" ref={menu.rootRef} onKeyDown={menu.onMenuKeyDown}>
      <button
        ref={menu.triggerRef}
        type="button"
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu.id : undefined}
        className={clsx("relative inline-flex min-h-10 items-center gap-1 whitespace-nowrap rounded-lg px-3 py-2 text-[11px] font-semibold transition", active ? "text-acc" : "text-mut hover:text-fg")}
      >
        {active && <m.span layoutId="nav-pill" className="nav-pill absolute inset-0 rounded-lg" transition={{ type: "spring", stiffness: 400, damping: 32 }} />}
        <span className="relative"><Tr>{sec.title}</Tr></span>
        <CaretDown size={13} className={clsx("relative transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <m.div
          id={menu.id}
          role="menu"
          aria-label={sec.title}
          initial={{ opacity: 0, y: -6, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
          className="popover-panel absolute left-0 z-30 mt-2 max-h-[calc(100dvh-6rem)] w-56 overflow-y-auto overscroll-contain p-1.5"
        >
          {sec.links.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              role="menuitem"
              tabIndex={-1}
              onClick={(e) => { menu.close(); onTab(l)(e); }}
              aria-current={isOn(l) ? "page" : undefined}
              className={clsx(
                "flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-semibold transition",
                isOn(l) ? "bg-acc/10 text-acc" : "text-mut hover:bg-white/[0.04] hover:text-fg",
              )}
            >
              <Tr>{l.label}</Tr>
              {l.soon && <SoonTag />}
            </Link>
          ))}
        </m.div>
      )}
    </div>
  );
}

/** The current page's group as a row of tabs above the page (DeFi: Swap, Bridge, UniPool, ...), so the pages of a
 *  section are one tap apart and each page stays about one thing. Nothing on Discover, token pages or STARKPad. */
export function SectionTabs() {
  const rawPath = usePathname();
  const path = rawPath === "/unipad" ? "/" : rawPath;
  const starkRoute = useStarkpadActive();
  const sections = useMoreSections(false);
  if (starkRoute || path === "/starknet" || path.startsWith("/starknet/")) return null;
  const sec = sections.find((x) => x.title !== "Owner" && onHref(path, x.links));
  if (!sec) return null;
  const on = onHref(path, sec.links);
  return (
    <nav aria-label={sec.title} className="-mx-3 mb-5 overflow-x-auto px-3 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden">
      <div className="mx-auto flex w-max items-center gap-1 rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
        {sec.links.map((l) => (
          <Link
            key={l.href}
            href={l.href}
            aria-current={l.href === on ? "page" : undefined}
            className={clsx(
              "inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-[12px] font-semibold transition [@media(pointer:coarse)]:min-h-9",
              l.href === on ? "bg-acc/12 text-acc" : "text-mut hover:bg-white/[0.04] hover:text-fg",
            )}
          >
            <Tr>{l.label}</Tr>
            {l.soon && <SoonTag />}
          </Link>
        ))}
      </div>
    </nav>
  );
}

/** The URL's #fragment, kept current (STARKPad's tabs live in it: /starknet#bridge). */
function useHash(path: string) {
  const [hash, setHash] = useState("");
  useEffect(() => {
    const read = () => setHash(window.location.hash.slice(1));
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [path]);
  return hash;
}

export function Nav() {
  const router = useRouter(); // primary links are warmed on hover / touch / focus (lib/client/warmRoute.ts)
  // UniPad's hub is prerendered as /unipad and served at / on unipad.family (a rewrite), where the
  // browser's pathname is "/": read both as "/" so the server HTML and hydration agree.
  const rawPath = usePathname();
  const path = rawPath === "/unipad" ? "/" : rawPath;
  const hash = useHash(path);
  // STARKPad (/starknet) is its own product: its own mark, its own tabs, no EVM chain picker.
  const starkRoute = useStarkpadActive();
  const stark = path === "/starknet" || path.startsWith("/starknet/") || starkRoute;
  const stocksHere = useStocksBHere();
  const primary = stark ? (stocksHere ? STARKPAD_LINKS_STOCKS : STARKPAD_LINKS) : PRIMARY;
  // STARKPad's links on another host (a Starknet token page on unipad.club) redirect to starkpad.fun: never prefetched
  const noPrefetch = useOffStarkpad() && stark ? false : undefined;
  // STARKPad is its own product: no UniPad links on its pages (its More holds its own tools).
  const unipadHost = useUnipadHost();
  const sections = useMoreSections(stark);
  // A Starknet token page lights up STARKPad's Terminal tab.
  // A tab of the STARKPad page (/starknet#bridge): on when that page shows that tab.
  const isOn = (l: NavLink) => {
    const [p, frag] = l.href.split("#");
    if (frag !== undefined) return path === p && (hash === frag || (frag === "board" && hash === "discover") || (!hash && frag === (stocksHere ? "stocks" : "board")));
    if (stark) return path === l.href || (l.label === "Terminal" && path.startsWith("/terminal"));
    return l.href === "/" ? path === "/" : l.href === activeHref;
  };
  const activeHref = onHref(path, [...PRIMARY, ...sections.flatMap((x) => x.links)]);
  const navLink = (l: NavLink) => (
    <Link
      key={l.href}
      href={l.href}
      prefetch={noPrefetch}
      onClick={onTab(l)}
      /* warmed on hover / touch / focus (lib/client/warmRoute.ts); never STARKPad's cross-host links */
      onPointerEnter={noPrefetch === false ? undefined : (e) => { if (e.pointerType === "mouse") warmRoute(router, l.href); }}
      onTouchStart={noPrefetch === false ? undefined : () => warmRoute(router, l.href)}
      onFocus={noPrefetch === false ? undefined : () => warmRoute(router, l.href)}
      className="relative inline-flex min-h-10 shrink-0 items-center whitespace-nowrap rounded-lg px-3 py-2 text-[11px] font-semibold transition"
      aria-current={isOn(l) ? "page" : undefined}
    >
      {isOn(l) && <m.span layoutId="nav-pill" className="nav-pill absolute inset-0 rounded-lg" transition={{ type: "spring", stiffness: 400, damping: 32 }} />}
      <span className={clsx("relative inline-flex items-center gap-1", isOn(l) ? "text-acc" : "text-mut hover:text-fg")}>
        <Tr>{l.label}</Tr>
        {l.soon && <SoonTag />}
      </span>
    </Link>
  );
  // Already on that page: switch the tab through the hash (the router only rewrites the URL for a
  // same-page #link, so the page would never hear about it).
  const onTab = (l: NavLink) => (e: React.MouseEvent) => {
    const [p, frag] = l.href.split("#");
    if (frag === undefined || path !== p || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    if (window.location.hash.slice(1) === frag) window.dispatchEvent(new HashChangeEvent("hashchange"));
    else window.location.hash = frag;
  };
  const [menu, setMenu] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback((restoreFocus = false) => {
    setMenu(false);
    if (restoreFocus) menuButtonRef.current?.focus();
  }, []);
  const headerRef = useDismiss<HTMLElement>(menu, closeMenu);

  // The link row is only shown inline where it actually FITS (xl+), and only the six
  // primary destinations - the rest sit under "More". Below xl everything collapses
  // into one menu. Clipping a link off the end is a navigation people never find, and
  // the network + wallet controls must stay reachable at every width.
  return (
    <>
      {/* dim the page behind the open menu. It lives OUTSIDE <header> on purpose: the
          header's backdrop-blur would otherwise contain this fixed element. */}
      {menu && <div className="fixed inset-0 z-20 bg-ink/80 lg:hidden" aria-hidden />}
      <header ref={headerRef} className="sticky top-0 z-30 px-2 pt-2 sm:px-4 sm:pt-3">
        <div className="nav-shell relative z-30 mx-auto flex max-w-7xl items-center gap-2 px-2.5 py-2 sm:gap-3 sm:px-3">
          {stark ? (
            <Link href="/starknet" prefetch={noPrefetch} aria-label="STARKPad home" className="group flex min-h-10 min-w-10 shrink-0 items-center gap-2">
              <span className="brand-mark grid h-9 w-9 shrink-0 place-items-center transition-transform group-hover:scale-105"><StarkpadMark size={34} /></span>
              <span className="hidden font-display text-[15px] font-semibold tracking-[-0.035em] text-white sm:block">STARK<span style={{ color: "#EC796B" }}>Pad</span></span>
            </Link>
          ) : (
            <Link href="/" aria-label={`${unipadHost ? "UniPad" : BRAND} home`} className="group flex shrink-0 items-center gap-2">
              {/* Both sites' marks are in the HTML and CSS shows the host's one (html[data-site]),
                  so unipad.family never flashes UniPad's mark before hydration. */}
              <span className="only-pad brand-mark grid h-9 w-9 shrink-0 place-items-center text-white transition-transform group-hover:scale-105">
                <ArcMark size={20} />
              </span>
              <span className="only-unipad not-elyspad grid h-9 w-9 shrink-0 place-items-center transition-transform group-hover:scale-105">
                <UnipadMark size={32} />
              </span>
              <span className="only-elyspad grid h-9 w-9 shrink-0 place-items-center transition-transform group-hover:scale-105">
                <ElyspadMark size={30} />
              </span>
              <span className="only-pad hidden font-display text-[15px] font-semibold tracking-[-0.035em] text-white sm:block">{BRAND}</span>
              <UnipadName className="only-unipad not-elyspad hidden font-display text-[15px] font-semibold tracking-[-0.035em] text-white sm:block" />
              <ElyspadName className="only-elyspad hidden font-display text-[15px] font-semibold tracking-[-0.035em] text-white sm:block" />
            </Link>
          )}

          {/* inline nav - only where every link fits without clipping */}
          <nav aria-label="Main navigation" className="ml-3 hidden items-center gap-0.5 lg:flex">
            {(stark ? primary : primary.slice(0, 1)).map(navLink)}
            {stark
              ? <GroupMenu key={path} sec={{ title: "More", links: sections.flatMap((x) => x.links) }} isOn={isOn} onTab={onTab} />
              : sections.map((sec) => <GroupMenu key={`${sec.title}${path}`} sec={sec} isOn={isOn} onTab={onTab} />)}
            {!stark && primary.slice(1).map(navLink)}
          </nav>

          <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
            {/* The network chooser renders everywhere EXCEPT the routes in
                NO_CHAIN_SWITCHER_ON (see the note there for why the bridge is the exception).
                It used to be off everywhere behind an env flag that production never set,
                which left four served chains and no way to move between them. */}
            {!stark && !switcherOff(path) && <ChainSwitcher />}
            {/* Only renders when the wallet is on a DIFFERENT chain than the page acts on, so
                it costs nothing in the normal case and is impossible to miss in the one that
                matters. Compact below sm, where the full label would push the wallet button off. */}
            {!stark && <span className="hidden sm:block"><NetworkSwitch /></span>}
            {!stark && <span className="sm:hidden"><NetworkSwitch compact /></span>}
            {!stark && <SearchButton className="hidden sm:grid" />}
            {!stark && <ThemeSwitcher />}
            {/* ONE wallet button for every network (components/wallet); STARKPad keeps its CTA style. */}
            {/* the page language (lib/i18n): every site, phones included */}
            <LanguagePicker />
            <WalletButton variant={stark ? "starkpad" : "nav"} />
            {/* menu button - everything below lg */}
            <button
              ref={menuButtonRef}
              type="button"
              onClick={() => setMenu((v) => !v)}
              aria-label={menu ? "Close menu" : "Open menu"}
              aria-expanded={menu}
              aria-controls={menu ? "mobile-navigation" : undefined}
              className="nav-control grid h-10 w-10 shrink-0 place-items-center transition hover:border-white/20 lg:hidden"
            >
              {menu ? <Close size={15} /> : <Menu size={15} />}
            </button>
          </div>
        </div>

        {/* collapsed menu */}
        {menu && (
          <m.nav
            id="mobile-navigation"
            aria-label="Main navigation"
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            className="popover-panel relative z-30 mx-auto mt-2 max-h-[calc(100dvh-6rem)] max-w-7xl overflow-y-auto overscroll-contain p-2 lg:hidden"
          >
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
              {primary.map((l) => (
                <Link
                  key={l.href}
                  href={l.href}
                  prefetch={noPrefetch}
                  onClick={(e) => { setMenu(false); onTab(l)(e); }}
                  aria-current={isOn(l) ? "page" : undefined}
                  className={clsx(
                    "flex min-h-[44px] items-center rounded-lg px-3 text-sm font-semibold transition",
                    isOn(l) ? "bg-acc/10 text-acc" : "text-mut hover:bg-white/[0.04] hover:text-fg",
                  )}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Tr>{l.label}</Tr>
                    {l.soon && <SoonTag />}
                  </span>
                </Link>
              ))}
            </div>
            {sections.map((sec) => (
              <div key={sec.title} role="group" aria-label={sec.title} className="mt-2 border-t border-white/[0.06] pt-2">
                <div className="label px-3 pb-1"><Tr>{sec.title}</Tr></div>
                <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                  {sec.links.map((l) => (
                    <Link
                      key={l.href}
                      href={l.href}
                      prefetch={noPrefetch}
                      onClick={(e) => { setMenu(false); onTab(l)(e); }}
                      aria-current={isOn(l) ? "page" : undefined}
                      className={clsx(
                        "flex min-h-[44px] items-center rounded-lg px-3 text-[13px] font-semibold transition",
                        isOn(l) ? "bg-acc/10 text-acc" : "text-mut hover:bg-white/[0.04] hover:text-fg",
                      )}
                    >
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <Tr>{l.label}</Tr>
                        {l.soon && <SoonTag />}
                      </span>
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </m.nav>
        )}
      </header>
    </>
  );
}
