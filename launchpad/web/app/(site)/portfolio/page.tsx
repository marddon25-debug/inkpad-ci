"use client";
// Portfolio: everything one person holds on every network, in one page, grouped by network.
// EVM chains read through /api/wallet (one request per live chain, the user's own address);
// Sui/Aptos and Starknet use their own wallets, so their groups open those portfolios in place.
// No chain has to be picked first, and nothing here signs.
import { ARC_ONLY } from "@/lib/arcOnly";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { Avatar } from "@/components/ui";
import { RemoteImgChain } from "@/components/TokenAvatar";
import { findStock } from "@/lib/stocks";
import { stockLogoUrls } from "@/lib/stockLogo";
import { ChainLogo } from "@/components/ChainLogo";
import { ChainStatusChip } from "@/components/ChainStatusChip";
import { useChain } from "@/components/ChainProvider";
import { useDiscover } from "@/components/DiscoverFeed";
import { useHostNetworks } from "@/components/NetworkPicker";
import { ApprovalsPanel } from "@/components/ApprovalsPanel";
import { ConnectWallet } from "@/components/ConnectWallet";
import { StarknetPortfolioCard } from "@/components/starknet/ChainEntries";
import { CaretDown, Wallet as WalletIcon } from "@/components/icons";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtBase, fmtCompact, fmtUsd } from "@/lib/format";
import { isUnread, UNREAD_QUOTE_USD } from "@/lib/unread";
import { readUsd } from "@/lib/usd";
import { rankHoldings, valueOf } from "@/lib/portfolioRank";
import { CHAINS, isDeployed, requiresConnectedWallet, type LaunchpadChain } from "@/lib/chains";
import { LIVE_NETWORKS, SOON_NETWORKS, badgeOf, networkOf } from "@/lib/networks";
import { LearnMore } from "@/components/LearnMore";
import { MyPositions } from "@/components/MyPnl";

// Sui/Aptos: the launchpad tokens an address holds (loads that chain's wallet SDK only when opened).
const MovePortfolio = dynamic(() => import("@/components/move/MovePortfolio").then((m) => m.MovePortfolio), {
  ssr: false,
  loading: () => <div className="p-4 text-sm text-mut">Loading…</div>,
});

interface Wallet {
  address: string;
  ethBalance: number | null;
  wethBalance: number | null;
  nativeSymbol: string;
  holdings: { address: string; symbol: string; name: string; balance: number; external?: boolean; href?: string; icon?: string; logo?: string; priceUsd?: number | null; liqUsd?: number | null }[];
  unread?: ("native" | "base" | "holdings")[];
  /** held tokens the server left out after ranking (dust / unpriced) */
  more?: number;
}

type View = "tokens" | "stocks" | "activity";
const VIEWS: [View, string][] = [["tokens", "Tokens"], ["stocks", "Stocks"], ["activity", "Activity"]];

const EVM = CHAINS.filter((c) => isDeployed(c) && c.kind !== "move");
const MOVE = CHAINS.filter((c) => isDeployed(c) && c.kind === "move");

/** What one network's group adds up to, reported up so the page can show one total. */
type Total = { usd: number; unread: boolean; held: boolean };

export default function Portfolio() {
  const { address, isConnected } = useAccount();
  const feed = useDiscover();
  const [totals, setTotals] = useState<Record<string, Total>>({});
  const report = useCallback((key: string, t: Total) => setTotals((p) => (p[key] && p[key].usd === t.usd && p[key].unread === t.unread && p[key].held === t.held ? p : { ...p, [key]: t })), []);

  // USD per token and per quote asset, per network, from the all-networks feed (the same cached
  // answer Discover reads). A rate is only ever taken from the network it was read on.
  const prices = useMemo(() => {
    const tok: Record<string, number> = {};
    const quote: Record<string, Record<string, number>> = {};
    let unread = false;
    for (const t of feed.data?.tokens ?? []) {
      tok[`${t.chain}:${t.address.toLowerCase()}`] = t.priceUsd;
      if (t.priceBase > 0 && t.priceUsd > 0) (quote[t.chain] ??= {})[t.quoteSymbol] = t.priceUsd / t.priceBase;
      if (isUnread(t, UNREAD_QUOTE_USD)) unread = true;
    }
    return { tok, quote, unread };
  }, [feed.data]);

  const evmShown = EVM.filter((c) => !requiresConnectedWallet(c) || (isConnected && !!address));
  const groups = Object.values(totals);
  const totalUsd = groups.reduce((s, t) => s + t.usd, 0);
  const anyUnread = prices.unread || groups.some((t) => t.unread);
  const total = readUsd({ data: { unread: anyUnread ? [UNREAD_QUOTE_USD] : [] }, usd: totalUsd, base: totalUsd, quoteSymbol: "" });
  // Some networks read, one did not (yet): what did read is a floor - an unread balance only adds - so show it as one
  // ("≥ $X") instead of a bare "-" over a page full of balances.
  const partial = anyUnread && !prices.unread && groups.some((t) => !t.unread);
  const empty = EVM.filter((c) => totals[c.key] && !totals[c.key].held);
  const others = useHostNetworks(LIVE_NETWORKS).filter((n) => !n.appChain);
  const [tracked, setTracked] = useTracked();
  // Tokens / Stocks / Activity (owner 2026-11-02: "the portfolio page needs to be simplified").
  const [view, setView] = useState<View>("tokens");

  return (
    <main className="space-y-5">
      <div>
        <h1 className="label">Portfolio</h1>
        {evmShown.length > 0 && <div className="mt-1 font-display text-4xl font-semibold tabular-nums tracking-tight text-white" title={total.title || undefined}>{partial ? `≥ ${fmtUsd(totalUsd)}` : total.text}</div>}
        {evmShown.length > 0 && partial && <div className="mt-0.5 text-[11px] text-mut">Some networks are still loading.</div>}
      </div>

      {evmShown.length > 0 && (
        <div role="tablist" aria-label="Portfolio" className="flex w-max gap-1 rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
          {VIEWS.map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setView(k)}
              className={clsx("min-h-8 rounded-lg px-3 text-[13px] font-medium transition", view === k ? "bg-acc/12 text-acc" : "text-mut hover:text-fg")}>{l}</button>
          ))}
        </div>
      )}

      {/* Activity: the connected wallet's own P&L (owner-only; asks for one free signature first) */}
      {isConnected && view === "activity" && <MyPositions />}
      {!isConnected && view === "activity" && <p className="hint">Connect a wallet to see your activity.</p>}

      {!isConnected && EVM.some(requiresConnectedWallet) && (
        <div className="glass rise-in relative mx-auto max-w-md overflow-hidden p-6 text-center sm:p-8">
          <div className="theme-accent relative mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl border border-white/[0.09] bg-white/[0.04]">
            <WalletIcon size={22} />
          </div>
          <h2 className="mb-5 font-display text-lg font-semibold text-white">Connect to see your portfolio</h2>
          <ConnectWallet fullWidth />
        </div>
      )}

      {evmShown.length > 0 && (
        <section aria-label="EVM networks" className={clsx("space-y-3", view === "activity" && "hidden")}>
          {evmShown.map((c) => (
            <ChainGroup key={c.key} cfg={c} address={isConnected ? address : undefined} prices={prices} report={report} tracked={tracked[c.key]} hideEmpty only={view === "stocks" ? "stocks" : "tokens"} />
          ))}
          {/* Nothing held anywhere: the next step, not a dead end. */}
          {view === "tokens" && isConnected && groups.length > 0 && !groups.some((t) => t.held) && (
            <div className="glass flex flex-wrap items-center justify-between gap-3 p-4">
              <span className="text-sm text-mut">Nothing here yet.</span>
              <div className="flex gap-2">
                <Link href="/" className="btn-primary btn-sm">Discover tokens</Link>
                <Link href="/create" className="btn-ghost btn-sm">Launch one</Link>
              </div>
            </div>
          )}
          {view === "tokens" && empty.length > 0 && (
            <p className="hint flex flex-wrap items-center gap-1.5">
              Nothing held on
              {empty.map((c) => <ChainLogo key={c.key} bare chainKey={c.key} color={c.color} label={c.label} size={14} />)}
              {empty.map((c) => c.label).join(", ")}.
            </p>
          )}
        </section>
      )}

      {/* Everything else, folded: tracking, other wallets' networks, approvals. */}
      {view === "tokens" && isConnected && evmShown.length > 0 && (
        <details className="glass group p-4">
          <summary className="cursor-pointer list-none text-sm font-semibold [&::-webkit-details-marker]:hidden">Track a token <span aria-hidden="true" className="inline-block text-mut transition group-open:rotate-90">›</span></summary>
          <div className="mt-3"><TrackToken chains={evmShown} tracked={tracked} setTracked={setTracked} /></div>
        </details>
      )}

      {view === "tokens" && !ARC_ONLY && (MOVE.length > 0 || others.length > 0) && (
        <details className="group space-y-2">
          <summary id="other-wallets" className="label cursor-pointer list-none [&::-webkit-details-marker]:hidden">Networks with their own wallet <span aria-hidden="true" className="inline-block transition group-open:rotate-90">›</span></summary>
          {MOVE.map((c) => <MoveGroup key={c.key} cfg={c} />)}
          {others.filter((n) => n.family !== "starknet").map((n) => (
            <Link key={n.key} href={n.href} className="glass flex items-center gap-3 p-3.5 transition hover:border-white/20">
              <ChainLogo chainKey={n.key} color={n.color} size={22} label={n.label} />
              <span className="min-w-0 flex-1 font-display text-sm font-semibold">{n.label}</span>
              <ChainStatusChip network={n} />
              <span className="text-xs text-mut">Open</span>
            </Link>
          ))}
          <StarknetPortfolioCard />
        </details>
      )}

      {view === "tokens" && SOON_NETWORKS.some((n) => n.mainnet) && (
        <div className="flex flex-wrap items-center gap-2" aria-label="Coming soon networks">
          <ChainStatusChip badge="soon" />
          {SOON_NETWORKS.filter((n) => n.mainnet).map((n) => (
            <span key={n.key} title={`${n.label}: Coming soon`}><ChainLogo bare chainKey={n.key} color={n.color} size={16} muted label={`${n.label}, coming soon`} /></span>
          ))}
        </div>
      )}

      {view === "tokens" && evmShown.length > 0 && <MoreTools />}
    </main>
  );
}

/** One EVM network's balances and launch tokens. */
function ChainGroup({ cfg, address, prices, report, tracked, hideEmpty, only = "tokens" }: {
  cfg: LaunchpadChain;
  address?: string;
  prices: { tok: Record<string, number>; quote: Record<string, Record<string, number>>; unread: boolean };
  report: (key: string, t: Total) => void;
  tracked?: string[];
  hideEmpty?: boolean;
  /** Which holdings to list; the group's total always counts all of them. */
  only?: "tokens" | "stocks";
}) {
  const who = address ? `&address=${address}` : "";
  const tok = tracked && tracked.length > 0 ? `&tokens=${tracked.join(",")}` : "";
  const wq = usePoll<Wallet>(withBase(`/api/wallet?chain=${cfg.key}${who}${tok}`), { every: 30_000 });
  const w = wq.data;
  const [showAll, setShowAll] = useState(false);
  const net = networkOf(cfg.key);
  const q = prices.quote[cfg.key] ?? {};
  const sameUnit = (a: string, b: string) => a === b || a === `W${b}` || `W${a}` === b;
  const usdOf = (sym: string) => q[sym] ?? (sameUnit(sym, cfg.baseSymbol) ? q[cfg.baseSymbol] ?? 0 : 0);
  // value = balance x price (our feed's, else the indexer's), capped at the pool's liquidity (lib/portfolioRank.ts)
  const holdings = (w?.holdings ?? [])
    .map((h) => ({ ...h, valueUsd: valueOf({ ...h, priceUsd: prices.tok[`${cfg.key}:${h.address.toLowerCase()}`] ?? h.priceUsd }) }))
    .sort((a, b) => b.valueUsd - a.valueUsd);
  const nativeUsd = (w?.ethBalance ?? 0) * usdOf(w?.nativeSymbol ?? cfg.nativeSymbol);
  // Arc: the base (0x3600…) is the ERC-20 face of the NATIVE USDC, one balance read twice, counted once.
  const baseIsNative = cfg.baseIsWrappedNative === false && w?.nativeSymbol === cfg.baseSymbol;
  const baseUsd = baseIsNative && w?.ethBalance !== null ? 0 : (w?.wethBalance ?? 0) * usdOf(cfg.baseSymbol);
  const groupUsd = nativeUsd + baseUsd + holdings.reduce((s, h) => s + h.valueUsd, 0);
  const held = !!w && ((w.ethBalance ?? 0) > 0 || (w.wethBalance ?? 0) > 0 || holdings.length > 0);
  const unread = (w?.unread ?? []).length > 0;
  // Reported after render; `report` ignores an unchanged value, so this cannot loop.
  useEffect(() => { if (w) report(cfg.key, { usd: groupUsd, unread, held }); }, [w, groupUsd, unread, held, cfg.key, report]);
  const usdCell = (n: number) => readUsd({ data: { unread: prices.unread ? [UNREAD_QUOTE_USD] : [] }, usd: n, base: n, quoteSymbol: "" });

  if (!w) {
    if (wq.error) return <div className="glass flex items-center gap-3 p-3.5 text-xs text-warn"><ChainLogo chainKey={cfg.key} color={cfg.color} size={18} label={cfg.label} /> {cfg.label}: balances did not load. Retrying.</div>;
    return <div className="skeleton h-[64px] rounded-2xl" />;
  }
  if (hideEmpty && !held && !unread) return null;
  const isStock = (h: { address: string; icon?: string }) => !!h.icon || !!findStock("robinhood", h.address);
  const inView = holdings.filter((h) => (only === "stocks") === isStock(h));
  if (only === "stocks" && inView.length === 0) return null;
  // our launches, stocks and anything worth DUST_USD+ first (at most MAX_SHOWN); dust and unpriced spam behind "Show all"
  const ranked = rankHoldings(inView.map((h) => ({ ...h, priceUsd: h.valueUsd > 0 && h.balance > 0 ? h.valueUsd / h.balance : 0, liqUsd: null, stock: isStock(h) })));
  const listed = showAll ? [...ranked.shown, ...ranked.hidden] : ranked.shown;
  const notListed = (w.more ?? 0);
  return (
    <div className="glass p-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <ChainLogo chainKey={cfg.key} color={cfg.color} size={22} label={cfg.label} />
        <span className="font-display font-semibold">{cfg.label}</span>
        {net && <ChainStatusChip badge={badgeOf(net)} />}
        <span className="ml-auto font-mono text-sm font-semibold tabular-nums" title={usdCell(groupUsd).title || undefined}>{usdCell(groupUsd).text}</span>
      </div>
      {unread && <p className="mt-2 text-[11px] text-warn">Partly synced: some balances did not read. Retrying automatically.</p>}
      {only === "tokens" && <div className="mt-3 grid grid-cols-2 gap-2 text-[12px]">
        <div className="rounded-xl border border-white/[0.06] px-3 py-2"><div className="text-mut">{w.nativeSymbol}</div><div className="num font-semibold">{w.ethBalance === null ? "-" : fmtBase(w.ethBalance, w.nativeSymbol)}</div></div>
        {!baseIsNative && <div className="rounded-xl border border-white/[0.06] px-3 py-2"><div className="text-mut">{cfg.baseSymbol}</div><div className="num font-semibold">{w.wethBalance === null ? "-" : fmtBase(w.wethBalance, cfg.baseSymbol)}</div></div>}
      </div>}
      {listed.length > 0 && (
        <div className="mt-2 grid gap-1.5">
          {listed.map((h) => (
            <Link key={h.address} prefetch={false} href={h.href ?? (h.external ? `/terminal/${h.address}?chain=${cfg.key}` : `/token/${h.address}?chain=${cfg.key}`)} className="flex items-center gap-3 rounded-xl px-2 py-2 transition hover:bg-white/[0.03]">
              {(() => {
                // a Uni stock or a stock token: its real logo (with fallbacks), never the generated glyph
                const stock = h.icon ? null : findStock("robinhood", h.address);
                const srcs = h.icon || stock ? stockLogoUrls(h.symbol, h.icon ?? stock?.icon) : [];
                const glyph = <Avatar address={h.address} symbol={h.symbol} size={34} logo={h.logo} />;
                return srcs.length ? <RemoteImgChain srcs={srcs} alt={h.symbol} size={34} className="shrink-0 rounded-full" fallback={glyph} /> : glyph;
              })()}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{h.name}</div>
                <div className="font-mono text-[11px] text-mut">${h.symbol}</div>
              </div>
              <div className="text-right">
                <div className="font-mono text-sm tabular-nums">{fmtCompact(h.balance)}</div>
                <div className="text-[11px] text-mut" title={usdCell(h.valueUsd).title || undefined}>≈ {usdCell(h.valueUsd).text}</div>
              </div>
              {/* The row opens the token's page, where buy and sell are; the chip says so. */}
              <span className="hidden shrink-0 rounded-lg border border-white/10 px-2.5 py-1 text-[12px] font-medium text-mut sm:inline">Trade</span>
            </Link>
          ))}
        </div>
      )}
      {(ranked.hidden.length > 0 || notListed > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-mut">
          {ranked.hidden.length > 0 && (
            <button type="button" onClick={() => setShowAll((v) => !v)} className="rounded-lg border border-white/10 px-2.5 py-1 hover:text-fg">
              {showAll ? "Hide small and unpriced tokens" : `Show all (${ranked.hidden.length} more: small or no price)`}
            </button>
          )}
          {notListed > 0 && <span>{notListed.toLocaleString("en-US")} more tokens with no value are not listed.</span>}
        </div>
      )}
    </div>
  );
}

/** A Sui/Aptos network: its own wallet, so its portfolio opens here on demand. */
function MoveGroup({ cfg }: { cfg: LaunchpadChain }) {
  const [open, setOpen] = useState(false);
  const net = networkOf(cfg.key);
  return (
    <div className="glass overflow-hidden">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center gap-3 p-3.5 text-left">
        <ChainLogo chainKey={cfg.key} color={cfg.color} size={22} label={cfg.label} />
        <span className="min-w-0 flex-1 font-display text-sm font-semibold">{cfg.label}</span>
        {net && <ChainStatusChip badge={badgeOf(net)} />}
        <CaretDown size={14} className={clsx("text-mut transition", open && "rotate-180")} />
      </button>
      {open && <div className="border-t border-white/[0.06] p-3"><MovePortfolio key={cfg.key} cfg={cfg} /></div>}
    </div>
  );
}

/** Approvals and creator verification, per network: behind one disclosure. */
function MoreTools() {
  const { chain, setChain } = useChain();
  return (
    <details className="glass p-4">
      <summary className="cursor-pointer text-sm font-semibold">Approvals and KYC</summary>
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Network">
        {EVM.map((c) => (
          <button key={c.key} type="button" onClick={() => setChain(c.key)} aria-pressed={chain === c.key}
            className={clsx("inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-semibold", chain === c.key ? "border-acc/45 bg-acc/10 text-fg" : "border-white/[0.08] text-mut hover:text-fg")}>
            <ChainLogo bare chainKey={c.key} color={c.color} size={14} label={c.label} /> {c.label}
          </button>
        ))}
      </div>
      <div className="mt-3 space-y-4">
        <ApprovalsPanel />
        {/* KYC is applied for per token, from the token's own page (components/KycApplyPanel.tsx,
            /api/kyc). The old creator-level fee panel here is retired: one flow, one price. */}
        <p className="hint">
          KYC is applied for from your token&apos;s page. <LearnMore to="kyc" />
        </p>
      </div>
    </details>
  );
}

const TRACK_KEY = "portfolio:tracked-tokens";

/** Tokens this browser tracks per network (any ERC-20, by address). Per-viewer, so localStorage. */
function useTracked(): [Record<string, string[]>, (next: Record<string, string[]>) => void] {
  const [v, setV] = useState<Record<string, string[]>>({});
  useEffect(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(TRACK_KEY) ?? "{}");
      if (raw && typeof raw === "object") setV(raw);
    } catch { /* private mode or bad JSON: start empty */ }
  }, []);
  const set = useCallback((next: Record<string, string[]>) => {
    setV(next);
    try { localStorage.setItem(TRACK_KEY, JSON.stringify(next)); } catch { /* not persisted */ }
  }, []);
  return [v, set];
}

/** Add any token by contract address, for tokens that did not launch on our pads. */
function TrackToken({ chains, tracked, setTracked }: { chains: LaunchpadChain[]; tracked: Record<string, string[]>; setTracked: (n: Record<string, string[]>) => void }) {
  const [chain, setChain] = useState(chains[0]?.key ?? "");
  const [addr, setAddr] = useState("");
  const ok = /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
  const list = Object.entries(tracked).flatMap(([k, a]) => a.map((x) => ({ k, x })));
  const add = () => {
    if (!ok || !chain) return;
    const a = addr.trim();
    const cur = tracked[chain] ?? [];
    if (!cur.some((x) => x.toLowerCase() === a.toLowerCase())) setTracked({ ...tracked, [chain]: [...cur, a].slice(-20) });
    setAddr("");
  };
  const remove = (k: string, x: string) => setTracked({ ...tracked, [k]: (tracked[k] ?? []).filter((y) => y !== x) });
  return (
    <div>
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <select className="input w-auto py-1.5 text-sm" value={chain} onChange={(e) => setChain(e.target.value)} aria-label="Network">
          {chains.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        <input className="input min-w-0 flex-1 py-1.5 font-mono text-sm" placeholder="0x…" value={addr} onChange={(e) => setAddr(e.target.value)} aria-label="Token contract address" spellCheck={false} />
        <button type="submit" className="btn-primary px-3 py-1.5 text-xs" disabled={!ok}>Track</button>
      </form>
      {list.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {list.map(({ k, x }) => (
            <li key={k + x} className="flex items-center gap-1.5 rounded-full border border-white/[0.08] px-2 py-0.5 font-mono text-[11px] text-mut">
              <ChainLogo bare chainKey={k} size={12} label={k} />
              {x.slice(0, 6)}…{x.slice(-4)}
              <button type="button" onClick={() => remove(k, x)} aria-label={`Stop tracking ${x}`} className="text-mut hover:text-white">×</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
