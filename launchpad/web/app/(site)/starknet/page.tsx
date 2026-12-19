"use client";
// /starknet - STARKPad: launch, trade and bridge on Starknet mainnet from the user's own wallet.
// Its own name and mark (arch-up stairs), in Starknet's navy + coral as SCOPED accents (like /rh
// wears Robinhood's lime): they never leak into UniPad's own accent.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { V2 } from "@/lib/starknet/v2";
import dynamic from "next/dynamic";
// The tabs behind the first one load when opened (Discover is what a visitor sees first; owner 2026-12-07). The launch
// form too: Discover's first load carries none of its code.
const LaunchForm = dynamic(() => import("@/components/starknet/LaunchForm").then((m) => m.LaunchForm), { ssr: false, loading: () => <TabSkeleton h="h-[720px]" /> });
const SwapBox = dynamic(() => import("@/components/starknet/SwapBox").then((m) => m.SwapBox), { ssr: false, loading: () => <TabSkeleton h="h-[460px]" /> });
const Tools = dynamic(() => import("@/components/starknet/Tools").then((m) => m.Tools), { ssr: false, loading: () => <TabSkeleton h="h-[420px]" /> });
const Portfolio = dynamic(() => import("@/components/starknet/Portfolio").then((m) => m.Portfolio), { ssr: false, loading: () => <TabSkeleton h="h-[360px]" /> });
const HolderLaunches = dynamic(() => import("@/components/starknet/HolderLaunches").then((m) => m.HolderLaunches), { ssr: false });
const BridgeTab = dynamic(() => import("@/components/starknet/BridgeTab").then((m) => m.BridgeTab), { ssr: false, loading: () => <TabSkeleton h="h-[446px]" /> });
import { useBoard } from "@/components/starknet/useBoard";
import { MarketGrid } from "@/components/starknet/MarketGrid";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
import { STARKTOOLS } from "@/lib/starknet/starktools/flag";
// Tools tab only (SNIP-9 bundle code): not in Discover's first load.
const BulkBuy = dynamic(() => import("@/components/starknet/curve/BulkBuy").then((m) => m.BulkBuy), { ssr: false, loading: () => <TabSkeleton h="h-[320px]" /> });
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { EKUBO, OZ_ERC20_CLASS, UDC, voyager } from "@/lib/starknet/constants";
import { shortAddr } from "@/lib/format";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { snAddress } from "@/lib/starknet/encode";
import { LearnMore } from "@/components/LearnMore";
import { Lock } from "@/components/icons";
import { TerminalSearch, localHits } from "@/components/TerminalSearch";
import { boardRows } from "@/lib/starknet/boardRows";
import { vetLookup } from "@/lib/starknet/vetting";
// Arc tokens on Starknet (Hyperlane + the multi-chain route code): loaded only when the tab opens
const MirrorTab = dynamic(() => import("@/components/starknet/MirrorTab").then((m) => m.MirrorTab), { ssr: false, loading: () => <TabSkeleton h="h-[420px]" /> });
// Verified-only tokenized stocks (dark: NEXT_PUBLIC_STARKNET_STOCKS=1; lib/starknet/stocks.ts)
const StocksTab = dynamic(() => import("@/components/starknet/StocksTab").then((m) => m.StocksTab), { ssr: false, loading: () => <TabSkeleton h="h-[420px]" /> });
import { STARKNET_STOCKS_ON } from "@/lib/starknet/stocks";
// S- stocks, route B (dark: NEXT_PUBLIC_STARKNET_STOCKS_B=1 + a filled lib/starknet/stockRouteB.json; stocks/flag.ts)
const StocksBTab = dynamic(() => import("@/components/starknet/stocks/StocksB").then((m) => m.StocksBTab), { ssr: false, loading: () => <TabSkeleton h="h-[420px]" /> });
import { stocksBHereNow, useStocksBHere } from "@/components/starknet/stocks/here";
// Phones (under 768 px): the shorter search hint and the fixed bottom bar (Discover / Trade / Launch / Bundle / Rewards)
import { PhoneNav } from "@/components/starknet/PhoneNav";
import { JoinViaLink } from "@/components/starknet/JoinViaLink";
import { usePhone } from "@/components/starknet/usePhone";
import { PHONE_SEARCH_PLACEHOLDER } from "@/lib/starknet/phoneBoard";
import { StarkStockMark } from "@/components/starknet/stocks/StarkStockMark";

// A lazy tab's placeholder holds about the tab's own height while its code downloads: the panel no longer collapses
// to ~40 px and springs back (measured 2026-12-07: Bridge CLS 0.11 desktop / 0.29 phone from that collapse).
function TabSkeleton({ h }: { h: string }) {
  return <div aria-busy="true" aria-label="Loading" className={clsx("skeleton w-full rounded-2xl", h)} />;
}

const HOME_TITLE = "STARKPad - launch, trade and bridge on Starknet";
type Tab = "launch" | "board" | "trade" | "stocks" | "mirror" | "bridge" | "portfolio" | "tools";
// The tab row; Tools sits in "More" (and #tools still opens it). `wide`: shown in the row from sm up only; on a phone
// they move into More (7 tabs + More printed "Portfolio" on top of "More" at 375 px).
// `soon` (owner 2026-12-07: "make stocks and mirror grey, and mention there: soon"): always listed, greyed, with a
// small Soon pill, never clickable; #stocks / #mirror land on Discover. Drop `soon` to open one again.
const TABS: { key: Tab; label: string; wide?: boolean; soon?: boolean }[] = [
  { key: "board", label: "Discover" },
  { key: "launch", label: "Launch" },
  { key: "trade", label: "Trade" },
  { key: "stocks", label: "Stocks", wide: true, soon: true },
  { key: "mirror", label: "Mirror", wide: true, soon: true },
  { key: "bridge", label: "Bridge" },
  { key: "portfolio", label: "Portfolio", wide: true },
];
const PHONE_MORE = TABS.filter((t) => t.wide);
/** Stocks opens only where the S- stocks gate is on AND the host is starkpad.fun (components/starknet/stocks/here.ts). */
// Owner 2026-12-19: "stocks section and tab must be as the main page and main thing .. everywhere .. for all devices".
// Where Stocks is open it is the FIRST tab, in the row on a phone too (not under More), and the tab the page opens on.
const STOCKS_FIRST = [...TABS.filter((t) => t.key === "stocks").map((t) => ({ ...t, soon: false, wide: false })), ...TABS.filter((t) => t.key !== "stocks")];
const STOCKS_FIRST_PHONE_MORE = PHONE_MORE.filter((t) => t.key !== "stocks");
const ALL_TABS: Tab[] = [...TABS.filter((t) => !t.soon).map((t) => t.key), "tools"];
/** #discover is the header's name for the board; a "soon" tab's link falls back to Discover. */
const HASH_ALIAS: Record<string, Tab> = { discover: "board", "launch-curve": "launch", ...Object.fromEntries(TABS.filter((t) => t.soon).map((t) => [t.key, "board" as Tab])) };
/** The small grey "Soon" pill with a lock (no emoji). */
const SoonPill = () => <span className="ml-1 inline-flex items-center gap-0.5 rounded-full border border-white/10 bg-white/[0.04] px-1.5 py-px align-middle text-[9.5px] font-semibold uppercase tracking-wide text-mut"><span aria-hidden className="inline-flex"><Lock size={9} /></span>Soon</span>;
const tabOfHash = (raw: string): Tab | null => { if (raw === "stocks" && stocksBHereNow()) return "stocks"; const h = (HASH_ALIAS[raw] ?? raw) as Tab; return ALL_TABS.includes(h) ? h : null; };
/** The tab a URL asks for: #launch, else ?tab=launch (old links); null = the default, Discover. */
const tabOfUrl = (hash: string, search: string): Tab | null => tabOfHash(hash) ?? tabOfHash(new URLSearchParams(search).get("tab") ?? "");
const scrollToTabs = () => requestAnimationFrame(() => document.getElementById("sp-tabs")?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }));
const TERMINAL_HREF = "/terminal/0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d?chain=starknet";

export default function StarknetPage() {
  // Stocks first where Stocks is open (owner 2026-12-19), Discover first elsewhere (owner 2026-12-07): visitors,
  // connected wallets, phones; only a #tab / ?tab= link opens another. (The server render is Discover; the effect
  // below moves to Stocks on load.)
  const [tab, setTab] = useState<Tab>("board");
  const stocksHere = useStocksBHere();
  const phone = usePhone();
  const tabs = stocksHere ? STOCKS_FIRST : TABS, phoneMore = stocksHere ? STOCKS_FIRST_PHONE_MORE : PHONE_MORE;
  const [bump, setBump] = useState(0);
  const [toolInit, setToolInit] = useState<"burn" | "send" | "wallets">("burn");
  // Arrived on #launch (header link, shared link): on a phone the hero drops its tagline and stats so the form is near.
  const board = useBoard(bump);
  // The ONE search (top of the page): STARKPad's own tokens answer instantly, and on Discover it filters the grid live.
  const [searchQ, setSearchQ] = useState("");
  const searchLocal = useMemo(() => {
    const d = board.data;
    if (!d) return null;
    const vet = vetLookup(d.vetted);
    return localHits(boardRows(d.external ?? [], d.launches, d.featured ?? [], d.stats?.strkUsd ?? 0, undefined, d.older ?? []), (t) => !!vet(t));
  }, [board.data]);
  const chainsQ = usePoll<{ chains: unknown[] }>(withBase("/api/starknet/route?chains=1"), { every: 1_800_000, persist: true });
  // (unread: "70+", the floor the routes have held since launch, rather than a precise-looking guess)
  const chainCount = chainsQ.data?.chains.length ?? null;
  const chainsLabel = chainCount === null ? "70+" : String(chainCount);
  // Its own title again after Back from a token page (Next kept the token's title on screen).
  useEffect(() => {
    setStarkpadTitle(HOME_TITLE);
    return () => setStarkpadTitle("");
  }, []);
  // ?token=0x… (a shared STARKPad token link): the token's own page, with its chart, trades and trade box
  useEffect(() => {
    const t = snAddress(new URLSearchParams(window.location.search).get("token") ?? "");
    if (t) window.location.replace(withBase(`/terminal/${t}?chain=starknet`));
  }, []);
  // #bridge, #board… deep-link straight to a tab.
  useEffect(() => {
    let seen: string | null = null;
    const read = (e?: Event) => {
      const raw = window.location.hash.slice(1);
      seen = raw;
      // (?tab= only on load: a later hashchange to an unknown hash keeps the current tab)
      const asked = e ? tabOfHash(raw) : tabOfUrl(raw, window.location.search);
      // No tab asked for on load: Stocks where it is open (the main page), else Discover stays.
      const h = asked ?? (!e && stocksBHereNow() ? "stocks" as Tab : null);
      if (!h) return;
      setTab(h);
      // On load with a tab hash, or from the header / a link: bring the tab into view, below the intro.
      if (asked && (!e || !(e as CustomEvent).detail?.quiet)) scrollToTabs();
    };
    read();
    // Arriving by an in-app link (the header's "Launch" from a token page): the router can write the #hash after this
    // effect ran, and writes it with no hashchange event, which left Discover highlighted over the Launch link. Look
    // again shortly; a hash already handled is not read twice.
    const late = [60, 400, 1200].map((ms) => setTimeout(() => { if (window.location.hash.slice(1) !== seen) read(); }, ms));
    // A click on a link to the hash already in the URL fires no hashchange: scroll anyway.
    const click = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href*='#']") as HTMLAnchorElement | null;
      if (!a || a.pathname !== window.location.pathname || a.hash !== window.location.hash) return;
      const h = tabOfHash(a.hash.slice(1));
      if (!h) return;
      setTab(h);
      scrollToTabs();
    };
    window.addEventListener("hashchange", read);
    document.addEventListener("click", click);
    return () => { late.forEach(clearTimeout); window.removeEventListener("hashchange", read); document.removeEventListener("click", click); };
  }, []);
  const go = (t: Tab, scroll = false) => {
    setTab(t);
    if (scroll) scrollToTabs();
    history.replaceState(null, "", `#${t}`);
    // (replaceState fires no hashchange: tell the header which tab is on, without scrolling)
    window.dispatchEvent(Object.assign(new HashChangeEvent("hashchange"), { detail: { quiet: true } }));
  };
  const s = board.data?.stats;

  return (
    <div className={clsx("mx-auto w-full", tab === "stocks" ? "max-w-none" : "max-w-[1080px] min-[1440px]:max-w-none")}>
      {/* No intro banner (owner 2026-12-09, of the hero with the headline, three buttons and three tiles: "this is not
          needed"): the page opens on search and the tabs. Launch, Bridge and the wallet are in the header, Claim creator
          fees is under More, the token count is on the grid. The page keeps one heading for readers and crawlers. */}
      <h1 className="sr-only">STARKPad: launch, trade and bridge on Starknet</h1>

      {/* Only for a visitor who came on a friend's referral link and has not joined yet (the weekly referral race). */}
      <JoinViaLink />

      {/* One clear search: any token by name, ticker or contract, Starknet first ("/" or Cmd/Ctrl+K). */}
      <TerminalSearch prefer="starknet" size="lg" className="mb-6 w-full md:mb-8" local={searchLocal} onQuery={setSearchQ} placeholder={phone ? PHONE_SEARCH_PLACEHOLDER : undefined} />

      {/* Tabs + More that always fit, whole words: on a phone at most five tabs + More (Stocks, Mirror and Portfolio move into More). */}
      <nav id="sp-tabs" className="mb-6 flex scroll-mt-20 items-stretch gap-0.5 sm:gap-1" aria-label="STARKPad">
        <div role="tablist" aria-label="STARKPad sections" className="flex min-w-0 flex-auto gap-0.5 overflow-x-auto [scrollbar-width:none] sm:gap-1 [&::-webkit-scrollbar]:hidden">
          {tabs.map((t) => t.soon ? (
            <span key={t.key} role="tab" id={`sp-tab-${t.key}`} aria-selected={false} aria-disabled="true" title="Coming soon" data-soon
              className={clsx(t.wide && "hidden sm:inline-flex", "inline-flex min-h-[44px] cursor-not-allowed select-none items-center whitespace-nowrap rounded-xl px-1 py-2 text-[12px] font-semibold tracking-[-0.01em] text-mut/50 sm:px-4 sm:text-sm")}>
              {t.label}<SoonPill />
            </span>
          ) : (
            <button key={t.key} role="tab" id={`sp-tab-${t.key}`} aria-selected={tab === t.key} aria-controls="sp-panel" type="button" onClick={() => go(t.key)}
              className={clsx(t.wide && "hidden sm:block", "min-h-[44px] flex-auto whitespace-nowrap rounded-xl px-1 py-2 text-[12px] font-semibold tracking-[-0.01em] transition sm:flex-none sm:px-4 sm:text-sm", tab === t.key ? "bg-[#EC796B]/15 text-[#EC796B] shadow-[inset_0_0_0_1px_rgba(236,121,107,.35)]" : "text-mut hover:bg-white/[0.03] hover:text-fg")}>
              {t.key === "stocks" && <StarkStockMark size={16} className="mr-1.5 inline-block h-4 w-4 align-[-3px]" />}{t.label}
            </button>
          ))}
        </div>
        <MoreMenu active={tab === "tools"} phoneActive={phoneMore.some((t) => t.key === tab)} phoneTabs={phoneMore.map((t) => ({ ...t, on: tab === t.key, go: () => go(t.key) }))} onTools={(t = "burn") => { setToolInit(t); go("tools"); }} />
      </nav>

      <section id="sp-panel" role="tabpanel" aria-labelledby={tab === "tools" ? "sp-more" : `sp-tab-${tab}`} className={clsx("glass min-w-0", tab === "stocks" ? "p-2.5 sm:p-4 lg:p-5" : "p-4 sm:p-6 lg:p-8", tab !== "board" && tab !== "stocks" && "min-[1440px]:mx-auto min-[1440px]:max-w-[1080px]")}>
        {/* Before the board's stats land, the deployed contracts (v2.json) answer: a form filled in
            the first seconds built a v1 plan that the server refused (409 "reload the page"). */}
        {tab === "launch" && <LaunchForm feeBps={s?.feeBps ?? 0} swapBps={s?.swapBps} supplyBps={s?.supplyBps ?? 0} v2={s ? !!s.v2 : !!V2.locker} platformBps={s?.platformBps ?? V2.platformBps} owner={s?.owner ?? V2.platformRecipient} onchainFee={s?.onchainFee ?? null} onLaunched={() => setBump((b) => b + 1)} />}
        {tab === "board" && <HolderLaunches />}
        {tab === "board" && <><MarketGrid data={board.data ?? null} error={!!board.error} q={searchQ} /></>}
        {/* owner 2026-12-09: stocks are bought only inside starkpad.fun (the Stocks tab route), never on another site */}
        {tab === "trade" && <div className="mx-auto max-w-md"><SwapBox onDone={() => setBump((b) => b + 1)} /></div>}
        {tab === "stocks" && (stocksHere ? <StocksBTab /> : STARKNET_STOCKS_ON && <StocksTab />)}
        {tab === "mirror" && <MirrorTab />}
        {tab === "bridge" && <BridgeTab chains={chainsLabel} onDone={() => setBump((b) => b + 1)} />}
        {tab === "portfolio" && <div className="mx-auto max-w-xl"><Portfolio refreshKey={bump} /></div>}
        {tab === "tools" && <><Link prefetch={false} href="/starknet/bundle" className="mx-auto mb-4 flex max-w-xl items-center justify-between gap-3 rounded-xl border border-[#EC796B]/30 bg-[#EC796B]/[0.06] px-4 py-3 text-sm hover:bg-[#EC796B]/[0.1]" data-tools-bundle><span><span className="block font-semibold text-fg">Bundle desk</span><span className="block text-[12px] text-mut">Many wallets: buy and sell together, holders, P&amp;L, alerts.</span></span><span aria-hidden className="text-[#EC796B]">Open</span></Link><Tools key={toolInit} initial={toolInit} /><div className="mx-auto mt-6 max-w-xl"><BulkBuy /></div></>}
      </section>

      {/* The markets under the Launch tab (owner 2026-12-07: coins in squares): the three featured STARKPad launches
          (vetted first, from the whole list) and the first trending cards; Discover has them all, with the toolbar. */}
      {tab === "launch" && (
        <section className="mt-6 md:mt-10">
          <h2 className="mb-4 font-display text-[18px] font-semibold leading-tight md:text-[20px]">Markets</h2>
          <MarketGrid data={board.data ?? null} preview={10} error={!!board.error} onSeeAll={() => go("board", true)} />
        </section>
      )}

      {phone !== false && <PhoneNav tab={tab} go={(t) => go(t, true)} stocks={stocksHere} />}

      <details className="mt-6 rounded-2xl border border-white/[0.07] p-4 text-xs text-mut">
        <summary className="cursor-pointer text-sm font-semibold text-fg">Contracts</summary>
        <dl className="mt-3 grid gap-1.5 sm:grid-cols-2">
          <Addr k="Token class (OpenZeppelin)" v={OZ_ERC20_CLASS} />
          <Addr k="Universal Deployer" v={UDC} link />
          <Addr k="Ekubo core" v={EKUBO.core} link />
          <Addr k="Ekubo positions" v={EKUBO.positions} link />
          <Addr k="Ekubo router" v={EKUBO.router} link />
          {s?.v2 && <Addr k="STARKPad token class (anti-snipe, rewards)" v={V2.tokenClass} />}
        </dl>
        <p className="mt-3">STARKPad holds no keys; every fee is shown before you sign. <LearnMore to="starknet" /> · <Link href={TERMINAL_HREF} className="text-acc hover:underline">terminal</Link> · <Link href="/starknet/terms" className="text-acc hover:underline">terms and risks</Link>.</p>
      </details>
    </div>
  );
}

/** "More" at the end of the tab row: Tools (a tab of its own, #tools), Terminal, Terms. */
function MoreMenu({ active, phoneActive = false, phoneTabs = [], onTools }: { active: boolean; phoneActive?: boolean; phoneTabs?: { key: string; label: string; on: boolean; go: () => void; soon?: boolean }[]; onTools: (t?: "burn" | "send" | "wallets") => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent | TouchEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("touchstart", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("touchstart", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const item = "block w-full rounded-lg px-3 py-2.5 text-left text-sm text-fg hover:bg-white/[0.05]";
  return (
    <div ref={box} className="relative shrink-0">
      <button type="button" id="sp-more" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className={clsx("flex min-h-[44px] items-center gap-1 whitespace-nowrap rounded-xl px-1.5 py-2 text-[12px] font-semibold tracking-[-0.01em] transition sm:px-4 sm:text-sm", active ? "bg-[#EC796B]/15 text-[#EC796B] shadow-[inset_0_0_0_1px_rgba(236,121,107,.35)]" : phoneActive ? "max-sm:bg-[#EC796B]/15 max-sm:text-[#EC796B] text-mut hover:bg-white/[0.03] hover:text-fg" : "text-mut hover:bg-white/[0.03] hover:text-fg")}>
        More<span aria-hidden className={clsx("text-[10px] transition-transform", open && "rotate-180")}>▾</span>
      </button>
      {open && (
        <div role="menu" aria-labelledby="sp-more" className="absolute right-0 z-30 mt-1 w-52 rounded-xl border border-white/[0.1] bg-[#0c0c4f] p-1 shadow-[0_18px_40px_-18px_rgba(0,0,0,.8)]">
          {phoneTabs.length > 0 && (
            <div className="sm:hidden">
              {phoneTabs.map((t) => t.soon
                ? <span key={t.key} role="menuitem" aria-disabled="true" title="Coming soon" data-soon className={clsx(item, "cursor-not-allowed text-mut/50 hover:bg-transparent")}>{t.label}<SoonPill /></span>
                : <button key={t.key} type="button" role="menuitem" className={clsx(item, t.on && "text-[#EC796B]")} onClick={() => { setOpen(false); t.go(); }}>{t.key === "stocks" && <StarkStockMark size={16} className="mr-1.5 inline-block h-4 w-4 align-[-3px]" />}{t.label}</button>)}
              <div className="my-1 border-t border-white/[0.07]" />
            </div>
          )}
          <Link role="menuitem" href="/starknet/creator" className={clsx(item, "font-semibold text-[#F2C94C]")} onClick={() => setOpen(false)}>Claim creator fees</Link>
          <Link role="menuitem" href="/starknet/rewards" className={clsx(item, "font-semibold")} onClick={() => setOpen(false)} data-nav-rewards>Earn: rewards and referrals</Link>
          <div className="my-1 border-t border-white/[0.07]" />
          <p className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-mut">Advanced tools</p>
          {STARKTOOLS && <Link role="menuitem" href="/starknet/tools" className={clsx(item, "font-semibold")} onClick={() => setOpen(false)} data-nav-starktools>StarkTools</Link>}
          <button type="button" role="menuitem" className={item} onClick={() => { setOpen(false); onTools("send"); }}>Multisend</button>
          {STARKNET_TOOLS && <button type="button" role="menuitem" className={item} onClick={() => { setOpen(false); onTools("wallets"); }}>Wallets</button>}
          <p className="px-3 pb-2 text-[11px] leading-snug text-mut">Orders: limit / stop on each token&apos;s page.</p>
          <div className="my-1 border-t border-white/[0.07]" />
          <button type="button" role="menuitem" className={clsx(item, active && "text-[#EC796B]")} onClick={() => { setOpen(false); onTools(); }}>Tools</button>
          <Link role="menuitem" href="/starknet/referrals" className={item} onClick={() => setOpen(false)}>Referrals</Link>
          <Link role="menuitem" href={TERMINAL_HREF} className={item} onClick={() => setOpen(false)}>Terminal</Link>
          <Link role="menuitem" href="/starknet/terms" className={item} onClick={() => setOpen(false)}>Terms</Link>
        </div>
      )}
    </div>
  );
}

function Addr({ k, v, link }: { k: string; v: string; link?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-white/[0.05] py-1">
      <dt className="shrink-0">{k}</dt>
      <dd className="num truncate text-white/70">{link ? <a href={voyager("contract", v)} target="_blank" rel="noreferrer" className="hover:text-white">{shortAddr(v)}</a> : shortAddr(v)}</dd>
    </div>
  );
}
