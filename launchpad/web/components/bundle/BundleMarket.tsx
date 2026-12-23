"use client";
// Chart + recent trades for the bundle dashboard. Same chart as the token page (its trades fold into
// candles), with the user's own bundle wallets passed as the highlighted set so their buys/sells
// stand out; the trade list marks them "yours". Polls every 15 s.
import { isBigTrade } from "@/lib/bigTrades";
import { fmtUsd } from "@/lib/format";
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { visiblePoll } from "@/lib/client/visibleInterval";
import dynamic from "next/dynamic";
import { part } from "@/lib/inkpad/parts";
import { getChain } from "@/lib/chains";
import { ARC_DYN_FEE_HOOKS } from "@/lib/arcFeeResolver";
import { withBase } from "@/lib/basePath";
import { fromPadTrades } from "@/lib/chartAdapters";
import { TRADES_KICK, useLiveTrades } from "@/lib/client/liveTrades";
import { deskFeed } from "@/lib/client/bundle/deskFeed";
import { isUnread, UNREAD_QUOTE_USD } from "@/lib/unread";
import { tapeKey } from "@/lib/bundleDesk";
import { elysiumTapeKey, elysiumTxUrl, filterTape, mergeTape, pickElysiumTrades, type ElysiumDetail, type TapeFilter } from "@/lib/elysium/market";
import { useOlderTrades } from "@/lib/elysium/useOlderTrades";
import { InkTape } from "@/components/inkpad/InkTape";

const TokenChart = dynamic(() => part(() => import("@/components/TokenChart")).then((m) => m.TokenChart), { ssr: false });

type Trade = { time: number; side: "buy" | "sell"; priceBase: number; baseAmount: number; tokenAmount: number; trader: string; txHash: string };
const ago = (t: number) => {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - t);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
};

/** A token from another launchpad: its tape and price come from the terminal's read (any Arc DEX / launchpad pool). */
type TermTrade = { time: number; side: "buy" | "sell"; priceUsd: number; quoteAmount: number; tokenAmount: number; trader: string; txHash: string };
const fromTerm = (t: TermTrade): Trade => ({ time: t.time, side: t.side, priceBase: t.priceUsd, baseAmount: t.quoteAmount, tokenAmount: t.tokenAmount, trader: t.trader, txHash: t.txHash });
const termPick = (j: unknown) => { const t = (j as { trades?: TermTrade[] })?.trades; return Array.isArray(t) ? t.map(fromTerm) : null; };

/** `chain` (default Arc): the Elysium bundler shows the same chart and tape for its pad launches (owner 2026-11-03:
 *  "make the bundle works exactly like the arc one"). Off Arc, candles come from the tape (no GeckoTerminal pool). */
export function BundleMarket({ token, pool, wallets, external = false, supply = 1_000_000_000, chain = "arc-mainnet", symbol = "Tokens" }: { token: string; pool: string; wallets: readonly string[]; external?: boolean; supply?: number; chain?: string; symbol?: string }) {
  const cfg = getChain(chain);
  // INK: its host counts every call. The whole tape is one answer that the CDN keeps for seconds and everybody shares, so
  // the desk reads that one (as the token page does) instead of asking for its own newest trades every 1.5 s.
  const ink = chain === "ink-mainnet";
  const [trades, setTrades] = useState<Trade[]>([]);
  const [qUsd, setQUsd] = useState(ink ? 0 : 1); // (0 = the coin's dollar price has not read: the chart is then in the coin itself)
  const [priceUsd, setPriceUsd] = useState(0);
  // The pool's quote symbol from /market (null until read). A Uni-stock pair's pool sits behind the pair launcher's own
  // hook, which GeckoTerminal 404s (audit UI-9): only a known USDC pool may ask it for candles.
  const [qSym, setQSym] = useState<string | null>(null);

  useEffect(() => {
    if (ink) {
      const feed = deskFeed(chain, token, 6_000, ({ market: m, trades: rows }) => {
        if (rows) setTrades(rows as Trade[]);
        if (m) { if (!isUnread(m, UNREAD_QUOTE_USD)) setQUsd(Number(m.quoteUsd) || 0); setPriceUsd(Number(m.priceUsd) || 0); setQSym(String(m.quoteSymbol ?? "")); }
      });
      // a trade sent from this page: the tape is read again while it lands
      const soon: ReturnType<typeof setTimeout>[] = [];
      const onKick = () => { feed.again(); soon.push(setTimeout(feed.again, 2_000), setTimeout(feed.again, 4_500)); };
      window.addEventListener(TRADES_KICK, onKick);
      return () => { feed.stop(); soon.forEach(clearTimeout); window.removeEventListener(TRADES_KICK, onKick); };
    }
    let dead = false;
    const load = () => {
      // Elysium: every token (any launchpad) from ElysPad's indexer, one cached read with the trader on each row - no
      // log scan, no pad-only reader.
      if (chain === "elysium-mainnet") {
        fetch(withBase(`/api/elysium/market/token/${token}`), { cache: "no-store" }).then((r) => r.json())
          .then((d: ElysiumDetail) => { if (dead || !Array.isArray(d?.recent)) return; setTrades(pickElysiumTrades({ trades: d.recent }) ?? []); setQUsd(d.hypeUsd || 0); setPriceUsd(d.priceUsd || 0); setQSym("HYPE"); }).catch(() => {});
        return;
      }
      if (external) {
        fetch(withBase(`/api/terminal/${token}?chain=${chain}&desk=1`), { cache: "no-store" }).then((r) => r.json())
          .then((d) => { if (dead) return; const t = termPick(d); if (t) setTrades(t); if (d?.stats?.priceUsd) setPriceUsd(Number(d.stats.priceUsd) || 0); }).catch(() => {});
        return;
      }
      fetch(withBase(`/api/token/${token}/trades?chain=${chain}`), { cache: "no-store" }).then((r) => r.json())
        .then((d) => { if (!dead && Array.isArray(d?.trades)) setTrades(d.trades); }).catch(() => {});
      fetch(withBase(`/api/token/${token}/market?chain=${chain}`), { cache: "no-store" }).then((r) => r.json())
        .then((d) => { if (!dead && d?.market) { setQUsd(d.market.quoteUsd || 1); setPriceUsd(d.market.priceUsd || 0); setQSym(String(d.market.quoteSymbol ?? "")); } }).catch(() => {});
    };
    load();
    const stop = visiblePoll(load, 30_000); // full tape + price; new trades arrive through the live feed
    return () => { dead = true; stop(); };
  }, [token, external, chain, ink]);

  // New trades within ~1.5 s (only the newest blocks are asked for); the full tape above refreshes slowly.
  const elys = chain === "elysium-mainnet";
  const liveUrl = useMemo(() => (since: number, fresh: boolean) => elys
    ? withBase(`/api/elysium/market/trades/${token}?since=${since}`)
    : external
    ? withBase(`/api/terminal/${token}?chain=${chain}&desk=1&live=1&since=${since}`)
    : withBase(`/api/token/${token}/trades?chain=${chain}&since=${since}${fresh ? "&fresh=1" : ""}`), [token, external, chain, elys]);
  const live = useLiveTrades<Trade>({ url: ink ? null : liveUrl, base: trades, key: elys ? elysiumTapeKey : tapeKey, time: (t) => t.time, every: 1_500, pick: elys ? pickElysiumTrades : external ? termPick : undefined, optimisticToken: token });
  // Elysium: the full history - the 200-trade snapshot, live trades, and older pages on demand (back to the first trade).
  const oldestLive = live.trades.length ? Math.min(...live.trades.map((t) => t.time)) : null;
  const hist = useOlderTrades(token, elys, oldestLive);
  const all = useMemo(() => (elys ? mergeTape(live.trades, hist.older) : live.trades), [elys, live.trades, hist.older]);
  const asc = useMemo(() => [...all].sort((a, b) => a.time - b.time), [all]);
  const inUsd = !ink || qUsd > 0;
  const chartTrades = useMemo(() => fromPadTrades(asc, inUsd ? qUsd : 1, qUsd), [asc, qUsd, inUsd]);
  const mine = useMemo(() => new Set(wallets.map((w) => w.toLowerCase())), [wallets]);
  const label = useMemo(() => new Map(wallets.map((w, i) => [w.toLowerCase(), `W${i + 1}`])), [wallets]);
  const [filter, setFilter] = useState<TapeFilter>("all");
  const [shown, setShown] = useState(200);
  useEffect(() => { setShown(200); setFilter("all"); }, [token]);
  // newest first; a one-tx bundle's wallets (same time) in a fixed order, so rows never jump
  const sorted = useMemo(() => (elys ? mergeTape(all) : [...asc].sort((a, b) => b.time - a.time || a.txHash.localeCompare(b.txHash) || b.tokenAmount - a.tokenAmount)), [elys, all, asc]);
  const filtered = useMemo(() => (elys ? filterTape(sorted, filter, mine) : sorted), [elys, sorted, filter, mine]);
  const recent = useMemo(() => filtered.slice(0, elys ? shown : 15), [filtered, elys, shown]);
  const more = () => { if (shown < filtered.length) setShown((n) => n + 200); else void hist.loadMore().then(() => setShown((n) => n + 200)); };

  return (
    <div className="glass space-y-3 p-3">
      <TokenChart trades={chartTrades} usd={inUsd} chainId={cfg.chainId} pool={pool} token={token} hasPool={chain === "arc-mainnet" && (external || (qSym === "USDC" && !ARC_DYN_FEE_HOOKS.some((h) => h.toLowerCase() === pool.toLowerCase()))) /* our v4 pools: candles from our own live trades (GeckoTerminal 404s them) */} spotUsd={priceUsd} dev={mine} quote={null} supply={supply} />
      {elys && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex rounded-lg border border-white/[0.08] p-0.5">
            {([["all", "All"], ["mine", "My wallets"], ["buy", "Buys"], ["sell", "Sells"]] as [TapeFilter, string][]).map(([k, l]) => (
              <button key={k} type="button" onClick={() => setFilter(k)} className={clsx("rounded-md px-2 py-0.5", filter === k ? "bg-white/10 text-fg" : "text-mut hover:text-fg")}>{l}{k === "mine" && mine.size ? ` (${filterTape(sorted, "mine", mine).length})` : ""}</button>
            ))}
          </div>
          <span className="text-mut">{filtered.length.toLocaleString("en-US")} trade{filtered.length === 1 ? "" : "s"} loaded{hist.more ? "" : " · full history"}</span>
        </div>
      )}
      {ink ? (recent.length
        ? <InkTape symbol={symbol} names={label} worth={(v) => (inUsd ? fmtUsd(v * qUsd) : "-")} rows={recent.map((t) => ({ key: `${t.txHash}:${t.trader}:${t.side}:${t.tokenAmount}`, time: t.time, side: t.side, tokens: t.tokenAmount, base: t.baseAmount, trader: t.trader, txHash: t.txHash }))}
            txUrl={(h) => (cfg.explorer ? `${cfg.explorer}/tx/${h}` : "")} whoUrl={(w) => (cfg.explorer ? `${cfg.explorer}/address/${w}` : "")} />
        : <p className="py-6 text-center text-sm text-mut">No trades yet</p>)
      : <div className={clsx("overflow-y-auto rounded-xl border border-white/[0.06]", elys ? "max-h-[28rem]" : "h-56")}>
        <table className="w-full text-[11px]">
          <thead className="sticky top-0 bg-black/40 text-mut">
            <tr><th className="p-2 text-left font-medium">Side</th><th className="p-2 text-right font-medium">Value</th><th className="p-2 text-right font-medium">Tokens</th><th className="p-2 text-left font-medium">Wallet</th><th className="p-2 text-right font-medium">When</th></tr>
          </thead>
          <tbody>
            {recent.length === 0 && <tr><td colSpan={5} className="p-3 text-center text-mut">{filter === "mine" ? "No trades from your bundle wallets loaded yet" : "No trades yet"}</td></tr>}
            {recent.map((t) => {
              const yours = !!t.trader && mine.has(t.trader.toLowerCase());
              const txUrl = elys ? elysiumTxUrl(t.txHash) : cfg.explorer ? `${cfg.explorer}/tx/${t.txHash}` : "";
              const who = t.trader ? `${t.trader.slice(0, 6)}…${t.trader.slice(-4)}` : "tx";
              return (
                <tr key={elys ? elysiumTapeKey(t) : `${t.txHash}:${t.trader}:${t.side}:${t.tokenAmount}`} data-big={isBigTrade(t.baseAmount * qUsd) ? t.side : undefined} className={`border-t border-white/[0.05] ${yours ? "bg-acc/[0.06]" : isBigTrade(t.baseAmount * qUsd) ? (t.side === "buy" ? "bg-up/[0.07]" : "bg-down/[0.07]") : ""}`}>
                  <td className={`p-2 font-semibold ${t.side === "buy" ? "text-up" : "text-down"}`}>{t.side}</td>
                  <td className={`p-2 text-right font-mono ${isBigTrade(t.baseAmount * qUsd) ? `font-bold ${t.side === "buy" ? "text-up" : "text-down"}` : "text-fg"}`}>{inUsd ? fmtUsd(t.baseAmount * qUsd) : "-"}</td>
                  <td className="p-2 text-right font-mono text-mut">{Math.round(t.tokenAmount).toLocaleString("en-US")}</td>
                  <td className="p-2 font-mono text-mut">
                    {txUrl ? <a href={txUrl} target="_blank" rel="noreferrer" className="hover:text-acc">{who}</a> : who}
                    {yours && <span className="ml-1.5 rounded-full bg-acc/15 px-1.5 text-[10px] text-acc">{label.get(t.trader.toLowerCase()) ?? "yours"}</span>}
                  </td>
                  <td className="p-2 text-right text-mut">{ago(t.time)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {elys && (shown < filtered.length || hist.more) && (
          <div className="border-t border-white/[0.05] p-2 text-center">
            <button type="button" className="btn-ghost btn-sm" disabled={hist.loading} onClick={more}>{hist.loading ? "Loading older trades…" : shown < filtered.length ? "Show more" : "Load older trades"}</button>
            {hist.err && <div className="mt-1 text-[11px] text-down">{hist.err}</div>}
          </div>
        )}
      </div>}
    </div>
  );
}
