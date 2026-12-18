"use client";
// THE BUNDLE DESK'S HOLDER BOOK (owner 2026-12-12: "we have plenty of space ... scan all the holders, and we can filter
// by removing our wallets, and airdropped wallets, and need to show me their pnl, holding time, money invested,
// entry"). Full desk width, one table, every column at once, sortable by its header. Every holder from the server's
// holder book (/api/starknet/holder-book: the token's whole Transfer scan + its whole stored tape, one row per swap,
// built once per token per 3 minutes for every viewer: lib/server/starknet/holderBook.ts); until it answers (or if it
// can't), the terminal's top holders with the trades the chart loaded, marked partial. Unknown values show "-".
// The DEV and linked-wallet markers are the terminal's, unchanged, and no filter hides an insider (only "Hide our
// wallets" hides a desk wallet, when the user turns it on). Clicking a row filters the desk's trade history to it.
// Past investors too (owner 2026-12-12: "make sure you're including all holders and investors"): every wallet the same
// tape saw trade that holds none now, tagged "exited", with its realized P&L, invested, sold and first / last trade;
// "Show exited investors" is on by default and the summary says whether they are in the totals. Columns can be hidden
// (the section's Columns menu), the table's height is the section's (--desk-h), desk wallets show their local names.
// pump.fun Starknet accounts (owner 2026-12-12): tagged "pump.fun" by the server from on-chain facts (lib/server/starknet/
// pumpAccounts.ts), with pump.fun's public username / linked wallet beside them, a chip, a count and their own summary.
// "Report | Table" (owner 2026-12-12: "holders report needs to be in the dashboard"): Report, the default once the book
// has rows, is the on-screen holder report (DeskHolderReport: headline figures + ranked lists); Table is the book below.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useToast } from "@/components/Toast";
import { Copy } from "@/components/icons";
import type { TerminalData, TerminalTrade } from "@/lib/server/terminal";
import type { HolderBook } from "@/lib/server/starknet/holderBook";
import { canonical } from "@/lib/devWallets";
import { EKUBO } from "@/lib/starknet/constants";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtCompact, fmtPct, fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { bookSummary, exitedRows, filterRows, holderRows, holdText, rowFigures, walletBooks, type HolderRow, type RowFigures } from "@/lib/starknet/holderPnl";
import { cleanAmount } from "@/lib/starknet/deskInput";
import { useDeskHide, useDeskLayout, useWalletLabels } from "@/lib/client/deskLayout";
import type { HolderCol } from "@/lib/starknet/deskLayout";
import { InlineError, RowsSkeleton } from "@/components/bundle/DeskSection";
import { DeskOrganicPnl } from "@/components/bundle/DeskOrganicPnl";
import { holderCounts } from "@/lib/starknet/holderCounts";
import { holderReportCsv } from "@/lib/starknet/holderReport";
import { DeskTimeline } from "@/components/bundle/DeskTimeline";
import { findHolders, hexKey, linkTag } from "@/lib/starknet/holderFind";
import { useHolderLinks } from "@/lib/client/holderLinks";
import { pumpLabel, pumpSummary } from "@/lib/starknet/pumpFun";
import { DeskHolderReport } from "@/components/bundle/DeskHolderReport";

type SortKey = "balance" | "invested" | "sold" | "entry" | "realized" | "unrealized" | "total" | "totalPct" | "firstBuy" | "lastTrade" | "held" | "trades";
const explorer = (a: string) => `https://voyager.online/contract/${a}`;
const signed = (v: number | null, fmt: (n: number) => string) => (v === null || !Number.isFinite(v) ? "-" : `${v > 0 ? "+" : v < 0 ? "-" : ""}${fmt(Math.abs(v))}`);
const tone = (v: number | null) => (v === null ? "text-mut" : v > 0 ? "text-up" : v < 0 ? "text-down" : "");
const ago = (t: number | null, now: number) => (t === null ? "-" : `${holdText(now - t)} ago`);
const exact = (t: number | null) => (t === null ? undefined : new Date(t * 1000).toLocaleString());

type Row = HolderRow & { f: RowFigures };
const sortVal = (r: Row, k: SortKey): number | null => {
  switch (k) {
    case "balance": return r.balance;
    case "invested": return r.investedUsd;
    case "sold": return r.soldUsd;
    case "entry": return r.avgEntryUsd;
    case "realized": return r.realizedUsd;
    case "unrealized": return r.f.unrealizedUsd;
    case "total": return r.f.totalUsd;
    case "totalPct": return r.f.totalPct;
    case "firstBuy": return r.firstBuy;
    case "lastTrade": return r.lastTrade;
    case "held": return r.since === null || r.balance <= 0 ? null : -r.since; // longest hold first when descending
    case "trades": return r.buys + r.sells;
  }
};

export function DeskHolders({ token, d, partial, trades, priceUsd, strkUsd, devs, mine, wallet, onWallet, onCount }: {
  token: string; d: TerminalData | null; partial: boolean; trades: readonly TerminalTrade[]; priceUsd: number; strkUsd: number;
  devs: ReadonlySet<string>; mine: ReadonlySet<string>; wallet: string | null; onWallet: (a: string | null) => void;
  /** the section header's count ("1,234 holders · 56 exited") */
  onCount?: (text: string | null) => void;
}) {
  const toast = useToast();
  const [layout] = useDeskLayout();
  const hidden = new Set<HolderCol>(layout.hide.holders);
  const col = (c: HolderCol) => !hidden.has(c);
  const labels = useWalletLabels();
  const nameOf = (a: string) => labels[canonical(a)]?.name ?? "";
  const q = usePoll<HolderBook>(withBase(`/api/starknet/holder-book?token=${token}`), { every: 60_000 });
  const book = q.data && Array.isArray(q.data.rows) && q.data.status !== "unavailable" ? q.data : null;
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: "balance", desc: true });
  // "Hide our wallets" (desk + platform / owner wallets), saved on this browser (owner 2026-12-12)
  const [hide, setHide] = useDeskHide();
  const hideOurs = hide.holders;
  const setHideOurs = (v: boolean) => setHide({ holders: v });
  const [reentryOnly, setReentryOnly] = useState(false);
  const [pumpOnly, setPumpOnly] = useState(false);
  const [hideReceived, setHideReceived] = useState(false);
  const [hideAllocations, setHideAllocations] = useState(false);
  const [hideContracts, setHideContracts] = useState(true);
  // holders now first (owner 2026-12-12: "needs to show token holders for now"); past investors one chip away
  const [showExited, setShowExited] = useState(false);
  // owner 2026-12-13: "left holders filter, and hide those who sold"
  const [exitedOnly, setExitedOnly] = useState(false);
  const [hideSellers, setHideSellers] = useState(false);
  const [minBal, setMinBal] = useState("");
  const [minInv, setMinInv] = useState("");
  // Find a wallet (owner 2026-12-12: "doesn't show me the address in holders"): a Starknet address, part of one, or an
  // EVM / Solana wallet through the STARKPad account this browser opened for it. A search looks past every filter.
  const [find, setFind] = useState("");
  const [view, setView] = useState<"report" | "table">("report");
  const { links, byStarknet } = useHolderLinks();
  const snCreator = d?.starknetLaunch?.creator ?? "";
  const insider = (a: string) => (snCreator && canonical(a) !== canonical(snCreator) ? "LINKED" : "DEV");
  const supply = d?.info.totalSupply || book?.supply || 0;

  // until the holder book answers: the terminal's top holders + the trades the chart loaded (partial, said so)
  const fallback = useMemo<HolderRow[]>(() => {
    if (book || d?.holders.status !== "ok" || !(supply > 0)) return [];
    const books = walletBooks(trades.map((t) => ({ time: t.time, side: t.side, tokenAmount: t.tokenAmount, valueUsd: t.valueUsd, trader: t.trader })), canonical);
    const top = d.holders.top.map((h) => ({ address: h.address, balance: (h.pct / 100) * supply }));
    const o = { supply, key: canonical, pools: new Map([[canonical(EKUBO.core), "Ekubo pools"]]), slack: 0.02 };
    // the top holders only: a wallet is a past investor here only when its own loaded trades net to zero
    return [...holderRows(top, books, o), ...exitedRows(top, books, { ...o, exact: false }).rows];
  }, [book, d?.holders, supply, trades]);
  const base = book?.rows ?? fallback;

  const now = Math.floor(Date.now() / 1000);
  const insiders = devs;
  const shown = useMemo<Row[]>(() => {
    const kept = find.trim() ? findHolders(base, find, links).rows : filterRows(base, { mine, insiders, creator: snCreator || null, hideOurs, hideReceived, hideAllocations, hideContracts, hideExited: !showExited && !pumpOnly, exitedOnly, hideSellers, reentryOnly, pumpOnly, minBalance: Number(cleanAmount(minBal)) || 0, minInvestedUsd: Number(cleanAmount(minInv)) || 0, key: canonical });
    const rows = kept.map((r) => ({ ...r, f: rowFigures(r, priceUsd, now) }));
    rows.sort((a, b) => {
      const x = sortVal(a, sort.k), y = sortVal(b, sort.k);
      if (x === null || y === null) return x === null && y === null ? b.balance - a.balance : x === null ? 1 : -1;
      return sort.desc ? y - x : x - y;
    });
    return rows;
    // (now moves every render: the figures follow the price and the minute, not the clock)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, find, links, mine, insiders, snCreator, hideOurs, hideReceived, hideAllocations, hideContracts, showExited, exitedOnly, hideSellers, reentryOnly, pumpOnly, minBal, minInv, priceUsd, sort]);
  const sum = useMemo(() => bookSummary(shown, priceUsd, now), [shown, priceUsd, now]);
  const pump = useMemo(() => pumpSummary(base, priceUsd, supply), [base, priceUsd, supply]);
  const found = useMemo(() => (find.trim() ? findHolders(base, find, links) : null), [base, find, links]);
  const exitedAll = book ? book.exited?.count ?? base.filter((r) => r.exited).length : base.filter((r) => r.exited).length;
  const holdersAll = book ? book.count : d?.holders.count ?? base.filter((r) => !r.exited).length;
  const countText = base.length ? `${holdersAll.toLocaleString("en-US")} holders${exitedAll ? ` · ${exitedAll.toLocaleString("en-US")} exited` : ""}` : null;
  useEffect(() => { onCount?.(countText); }, [countText, onCount]);
  const strk = (v: number | null) => (strkUsd > 0 && v !== null ? signed(v / strkUsd, (n) => `${fmtCompact(n)} STRK`) : "-");

  if (!d && !book) return q.error ? <InlineError text="The holder book didn't load." onRetry={() => void q.refresh()} /> : <div className="text-xs"><p className="mb-2 text-mut" aria-live="polite">Loading holders…</p><RowsSkeleton /></div>;
  if (!base.length) {
    const scanning = q.loading || d?.holders.scanning || partial;
    if (scanning) return <div className="text-xs" data-desk-holders-empty><p className="mb-2 text-mut" aria-live="polite">Reading every holder…</p><RowsSkeleton rows={5} /></div>;
    if (q.error) return <InlineError text="The holder book didn't load." onRetry={() => void q.refresh()} />;
    return <p className="py-6 text-center text-xs text-mut" data-desk-holders-empty>{book?.note ? `${book.note}. ` : ""}No holders yet: they show here once anyone buys this token.</p>;
  }
  const total = holdersAll;
  const cov = book?.coverage;
  const scope = !book
    ? `Top ${base.length} holders and the last ${trades.length.toLocaleString("en-US")} trades while every holder is read.`
    : cov?.scope === "full" ? `Figures from all ${cov.trades.toLocaleString("en-US")} trades since launch.`
      : cov?.scope === "since" ? `Figures from ${cov.trades.toLocaleString("en-US")} stored trades since ${new Date((cov.since ?? 0) * 1000).toLocaleString()}: older buys read as received.`
        : "No stored trades: figures unknown.";
  const th = (k: SortKey, label: ReactNode, title?: string, cls = "text-right") => (
    <th className={`py-2 pr-3 font-semibold ${cls}`} aria-sort={sort.k === k ? (sort.desc ? "descending" : "ascending") : "none"} title={title}>
      <button type="button" onClick={() => setSort((s) => ({ k, desc: s.k === k ? !s.desc : true }))} className={`rounded uppercase tracking-wide focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${sort.k === k ? "text-acc" : "hover:text-fg"}`}>{label}{sort.k === k ? (sort.desc ? " ▾" : " ▴") : ""}</button>
    </th>
  );
  const chip = (on: boolean, set: (v: boolean) => void, label: string, data: string) => (
    <button type="button" aria-pressed={on} onClick={() => set(!on)} className={`inline-flex min-h-11 items-center rounded-full border px-3 font-semibold transition sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${on ? "border-acc/50 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`} {...{ [`data-filter-${data}`]: "" }}>{label}</button>
  );
  const numField = "w-24 rounded-md border border-white/10 bg-black/30 px-2 py-2 font-mono text-[16px] text-fg outline-none focus:border-acc/50 focus-visible:ring-2 focus-visible:ring-acc/40 sm:py-1 sm:text-[12px]";
  const tags = (r: HolderRow) => (
    <>
      {devs.has(canonical(r.address)) && (insider(r.address) === "LINKED" ? <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-white/35 align-middle" title="Linked to the launch: received tokens in the launch transaction (an allocation or airdrop), was funded by the creator, or traded in the same transaction as the creator" aria-label="Linked wallet" /> : <span className="ml-1 rounded bg-warn/15 px-1 text-[10px] font-bold text-warn">DEV</span>)}
      {mine.has(canonical(r.address)) && <span className="ml-1 rounded bg-acc/15 px-1 text-[10px] font-bold text-acc" title="One of this desk's wallets" data-desk-wallet-tag>desk</span>}
      {r.platform && <span className="ml-1 rounded border border-acc/30 px-1 text-[10px] text-acc" title="STARKPad's platform / fee wallet">platform</span>}
      {r.kind !== "wallet" && <span className="ml-1 rounded border border-line px-1 text-[10px]" title="A pool or contract: left out of the totals">{r.label ?? (canonical(r.address) === canonical(EKUBO.core) ? "Ekubo pools" : "contract")}</span>}
      {r.received && <span className="ml-1 rounded border border-white/15 px-1 text-[10px] text-mut" data-received
        title={`Holds ${fmtCompact(r.receivedTokens)} tokens its buys minus sells don't explain${r.allocation > 0 ? ` (${fmtCompact(r.allocation)} a launch allocation)` : ""}: an airdrop or a transfer in. Cost and P&L cover the bought part only.`}>{r.receivedOnly ? (r.allocation > 0 ? "allocation" : "received") : `+${fmtCompact(r.receivedTokens)} received`}</span>}
      {r.reentries > 0 && <span className="ml-1 rounded border border-[#EC796B]/40 bg-[#EC796B]/10 px-1 text-[10px] font-semibold text-[#EC796B]" title="Sold out (95% or more) and bought again. Click the row for its history." data-reentered>Re-entered x{r.reentries}</span>}
      {(byStarknet.get(hexKey(r.address)) ?? []).map((l) => <span key={l.kind + l.source} className="ml-1 rounded border border-acc/40 px-1 text-[10px] font-semibold text-acc" title={`The STARKPad account of ${l.kind === "evm" ? "EVM" : "Solana"} wallet ${l.source} (opened in this browser): buys made with that wallet land here`} data-holder-evm>{linkTag(l)}</span>)}
      {r.pumpFun && <span className="ml-1 rounded border border-[#7CF2A0]/40 bg-[#7CF2A0]/10 px-1 text-[10px] font-semibold text-[#7CF2A0]" data-pump-fun
        title={`A pump.fun Starknet account (${r.pumpFun.how === "class" ? "its on-chain class is pump.fun's PumpKeyAccount" : r.pumpFun.how === "pool" ? "pump.fun's DepositPool named it as the buyer or seller of this token; not deployed yet" : "a pump.fun trade of this token landed in it"}): pump.fun opens one per user, keyed by pump.fun, not by the user's own wallet.${r.pumpFun.username || r.pumpFun.evm || r.pumpFun.svm ? ` pump.fun's public profile: ${pumpLabel(r.pumpFun).replace(/^pump\.fun: /, "")}.` : ""}`}>pump.fun</span>}
      {r.pumpFun && (r.pumpFun.username || r.pumpFun.evm || r.pumpFun.svm) && <span className="ml-1 text-[10px] text-mut" data-pump-fun-profile>{pumpLabel(r.pumpFun)}</span>}
      {r.exited && <span className="ml-1 rounded border border-down/30 bg-down/10 px-1 text-[10px] font-semibold text-down" title="A past investor: traded this token and holds none now. Its realized P&L is final." data-exited>Exited</span>}
    </>
  );
  const addr = (r: HolderRow) => (
    <>
      {nameOf(r.address) && <span className="mr-1 font-sans font-semibold text-fg" title={labels[canonical(r.address)]?.note || "Your name for this desk wallet (this browser only)"} data-wallet-label>{nameOf(r.address)}</span>}
      <a href={explorer(r.address)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="rounded transition hover:text-acc focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc">{shortAddr(r.address)}</a>
      <button type="button" aria-label="Copy address" title="Copy address" className="ml-1 inline-grid h-8 w-8 place-items-center align-middle text-mut hover:text-fg sm:h-5 sm:w-5"
        onClick={(e) => { e.stopPropagation(); void navigator.clipboard?.writeText(r.address).then(() => toast({ kind: "ok", text: "Address copied" })).catch(() => {}); }}><Copy size={11} /></button>
    </>
  );
  const downloadCsv = () => {
    const csv = holderReportCsv(base, { token, symbol: d?.info.symbol, priceUsd, nowSec: Math.floor(Date.now() / 1000), key: canonical, mine, insiders });
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url; a.download = `starkpad-holders-${token.slice(0, 10)}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  const pick = (r: Row) => onWallet(wallet && canonical(wallet) === canonical(r.address) ? null : r.address);
  // the picked wallet's row opens its history (the same click filters the trade history to it)
  const isOpen = (r: Row) => r.kind === "wallet" && !!wallet && canonical(wallet) === canonical(r.address);
  const span = 1 + (["balance", "invested", "sold", "entry", "realized", "unrealized", "total", "totalPct", "firstBuy", "lastTrade", "held", "trades"] as HolderCol[]).filter(col).length;

  return (
    <div className="space-y-2 text-xs" data-desk-holders-list>
      <div className="inline-flex rounded-full border border-white/10 p-0.5" role="group" aria-label="Holder book view" data-holder-view>
        {(["report", "table"] as const).map((v) => (
          <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)} data-holder-view-option={v}
            className={`inline-flex min-h-11 items-center rounded-full px-4 font-semibold transition sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${view === v ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>{v === "report" ? "Report" : "Table"}</button>
        ))}
      </div>
      {view === "report" ? (
        <DeskHolderReport token={token} symbol={d?.info.symbol} rows={base} priceUsd={priceUsd} supply={supply} mine={mine} insiders={insiders} creator={snCreator || undefined}
          hideOurs={hideOurs} setHideOurs={setHideOurs} hideAllocations={hideAllocations} setHideAllocations={setHideAllocations}
          wallet={wallet} onWallet={onWallet} walletCell={(r) => <>{addr(r)}{tags(r)}</>} onCsv={downloadCsv}
          scope={<>{scope}{book?.status === "partial" && book.note ? ` Partial: ${book.note}.` : ""}</>} />
      ) : (<>
      {(() => {
        // HOLDER COUNTS (owner 2026-12-12): new holders, fully exited investors, and how many ordinary (unflagged)
        // investors are left. "Flagged" = ours, platform, DEV / linked, allocation-only or received-only, pools.
        const c = holderCounts(base, { key: canonical, mine, insiders, nowSec: now });
        const n = (v: number) => v.toLocaleString("en-US");
        const cell = (label: string, v: string, title: string, on?: () => void) => (
          <div className="min-w-0 rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-1.5" title={title}>
            <dt className="text-[10px] uppercase tracking-wide text-mut">{label}</dt>
            <dd className="num text-[13px] font-semibold">{on ? <button type="button" onClick={on} className="hover:text-acc hover:underline">{v}</button> : v}</dd>
          </div>
        );
        return (
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8" data-holder-counts>
            {cell("Holders now", n(c.holdersNow), "Wallets holding this token now (pools and contracts not counted)")}
            {cell("Unflagged investors left", n(c.unflaggedNow), "Holding now, bought it, and not ours, platform, DEV / linked, allocation-only or received-only")}
            {cell("New holders 24h", n(c.new24h), "Holding now, and their hold started in the last 24 hours")}
            {cell("New holders 7d", n(c.new7d), "Holding now, and their hold started in the last 7 days")}
            {cell("Fully exited", `${n(c.exited)}${c.exited24h ? ` (${n(c.exited24h)} today)` : ""}`, "Traded this token and hold none now. Click to list them", () => setShowExited(true))}
            {cell("Exited, unflagged", n(c.exitedUnflagged), "Ordinary investors (not ours, platform, DEV / linked) who sold everything")}
            {cell("Re-entered", n(c.reentered), "Sold out (95% or more) and bought again. Click to list them", () => setReentryOnly(true))}
            {cell("pump.fun holders", `${n(c.pumpNow)}${c.pumpExited ? ` (+${n(c.pumpExited)} exited)` : ""}`, "pump.fun Starknet accounts holding now (known from their on-chain class or a pump.fun trade). Click to list them", () => setPumpOnly(true))}
          </dl>
        );
      })()}
      {pump.holders + pump.exited > 0 && (
        <p className="rounded-lg border border-[#7CF2A0]/20 bg-[#7CF2A0]/[0.04] px-2.5 py-1.5 text-[11px]" data-pump-summary title="pump.fun Starknet accounts in this book: each pump.fun user trades from an account pump.fun opens for them. Unknown values are never counted as 0.">
          <button type="button" onClick={() => setPumpOnly(!pumpOnly)} className="mr-2 font-semibold text-[#7CF2A0] hover:underline">pump.fun holders</button>
          <span className="num">{pump.holders.toLocaleString("en-US")}</span><span className="text-mut"> holding{pump.exited ? ` (+${pump.exited.toLocaleString("en-US")} exited)` : ""} · hold </span>
          <span className="num">{fmtCompact(pump.held)}{pump.heldPct === null ? "" : ` (${fmtPct(pump.heldPct)})`}</span>
          <span className="text-mut"> · invested </span><span className="num">{fmtUsdCompact(pump.investedUsd)}{pump.investedUnknown ? ` (+${pump.investedUnknown} unknown)` : ""}</span>
          <span className="text-mut"> · P&L </span><span className={`num ${tone(pump.totalUsd)}`}>{signed(pump.totalUsd, fmtUsdCompact)}{pump.totalUnknown ? ` (+${pump.totalUnknown} unknown)` : ""}</span>
        </p>
      )}
      <DeskOrganicPnl rows={base} mine={mine} priceUsd={priceUsd} supply={supply} onWallet={onWallet} hideOurs={hideOurs} />
      <div className="flex flex-wrap items-center gap-2">
        {chip(showExited, setShowExited, "Show exited investors", "exited")}
        {chip(exitedOnly, (v) => { setExitedOnly(v); if (v) setHideSellers(false); }, "Left holders only", "left-only")}
        {chip(hideSellers, (v) => { setHideSellers(v); if (v) setExitedOnly(false); }, "Hide sellers", "hide-sellers")}
        {chip(hideOurs, setHideOurs, "Hide our wallets", "ours")}
        {chip(reentryOnly, setReentryOnly, "Re-entered only", "reentered")}
        {chip(pumpOnly, setPumpOnly, "pump.fun holders", "pumpfun")}
        {chip(hideAllocations, setHideAllocations, "Hide launch allocations", "allocations")}
        {chip(hideReceived, setHideReceived, "Hide airdropped / received-only", "received")}
        {chip(hideContracts, setHideContracts, "Hide pools / contracts", "contracts")}
        <label className="flex items-center gap-1 text-mut">Find a wallet
          <input value={find} onChange={(e) => setFind(e.target.value)} spellCheck={false} autoComplete="off" placeholder="Starknet, EVM or Solana address" className="w-64 rounded-md border border-white/10 bg-black/30 px-2 py-2 font-mono text-[16px] text-fg outline-none focus:border-acc/50 focus-visible:ring-2 focus-visible:ring-acc/40 sm:py-1 sm:text-[12px]" data-holder-find />
        </label>
        <label className="flex items-center gap-1 text-mut">Min balance
          <input value={minBal} onChange={(e) => setMinBal(cleanAmount(e.target.value))} onFocus={(e) => e.currentTarget.select()} inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder="0" className={numField} />
        </label>
        <label className="flex items-center gap-1 text-mut">Min invested $
          <input value={minInv} onChange={(e) => setMinInv(cleanAmount(e.target.value))} onFocus={(e) => e.currentTarget.select()} inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder="0" className={numField} />
        </label>
      </div>
      <p className="text-[11px]" data-desk-holders-summary>
        <button type="button" disabled={!base.length} data-holder-report
          title="Every holder and past investor of this token, with invested, entry, P&L and hold time (CSV, opens in any spreadsheet)"
          onClick={downloadCsv}
          className="mr-2 inline-flex min-h-11 items-center rounded-full border border-[#EC796B]/40 px-2.5 text-[11px] font-semibold text-[#EC796B] transition hover:bg-[#EC796B]/10 disabled:opacity-40 sm:min-h-7 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc">Download full holder report</button>
        <span className="mr-2 font-semibold text-fg" data-desk-holders-now>Holders now: {holdersAll.toLocaleString("en-US")}</span>
        <span className="font-semibold">Holder book: {total.toLocaleString("en-US")} holders scanned</span>
        <span className="font-semibold">{exitedAll ? ` + ${exitedAll.toLocaleString("en-US")} past investors (exited)` : ""}</span>
        <span className="text-mut"> · showing {shown.length.toLocaleString("en-US")} ({sum.wallets.toLocaleString("en-US")} wallets: {sum.holders.toLocaleString("en-US")} holding, {sum.exited.toLocaleString("en-US")} exited) · invested </span>
        <span className="num">{fmtUsdCompact(sum.investedUsd)}{sum.investedUnknown ? ` (+${sum.investedUnknown} unknown)` : ""}</span>
        <span className="text-mut"> · realized </span>
        <span className={`num ${tone(sum.realizedUsd)}`}>{signed(sum.realizedUsd, fmtUsdCompact)}{sum.realizedUnknown ? ` (+${sum.realizedUnknown} unknown)` : ""}</span>
        <span className="text-mut"> · unrealized </span>
        <span className={`num ${tone(sum.unrealizedUsd)}`}>{signed(sum.unrealizedUsd, fmtUsdCompact)}{sum.unrealizedUnknown ? ` (+${sum.unrealizedUnknown} unknown)` : ""}</span>
        <span className="text-mut" data-desk-holders-exited-note> · totals {showExited && exitedAll ? "include" : "exclude"} exited investors</span>
        {wallet && <button type="button" onClick={() => onWallet(null)} className="ml-2 inline-flex min-h-11 items-center text-acc hover:underline sm:min-h-0">trades: {shortAddr(wallet)} (clear)</button>}
      </p>
      <p className="text-[11px] text-mut" data-desk-holders-scope title="Invested: every buy at its USD value at the time. Cost: the bought tokens still held, average-cost. Realized: what sells received minus their average cost. Unrealized: the bought tokens held at the price now minus their cost. Received tokens (airdrops, allocations, transfers in) have no cost and are not in the P&L. Pools and contracts are left out of the totals.">
        {scope}{book?.status === "partial" && book.note ? ` Partial: ${book.note}.` : ""}{book?.truncatedRows ? ` Largest ${book.rows.filter((r) => !r.exited).length.toLocaleString("en-US")} holders listed.` : ""}{book?.exited?.truncated ? ` Largest ${book.rows.filter((r) => r.exited).length.toLocaleString("en-US")} exited investors listed.` : ""}{book?.exited && !book.exited.exact ? " Exited: wallets whose own trades net to zero (the holder scan is still reading)." : ""}{q.error && book ? " Showing the last answer: the newest didn't load." : ""} Click a holder to see its history (buys, sells, exits and re-entries) and filter the trades to it.
      </p>
      {found?.note && <p className="text-[11px] text-warn" data-holder-find-note>{found.note}</p>}
      {!shown.length ? (
        <p className="py-6 text-center text-mut" data-desk-holders-none>{find.trim() ? "No holder matches that address." : "No holder matches these filters. Turn a filter off or clear the minimums above."}</p>
      ) : (
        <>
          {/* phone: one card per holder */}
          <ul className="space-y-1.5 overflow-auto overscroll-contain sm:hidden" style={{ maxHeight: "var(--desk-h, 640px)" }} data-desk-holders-cards>
            {shown.map((r) => (
              <li key={r.address} onClick={() => pick(r)} className={`cursor-pointer rounded-lg border px-3 py-2 ${wallet && canonical(wallet) === canonical(r.address) ? "border-acc/50" : "border-white/[0.06]"} ${r.exited ? "opacity-80" : ""}`}>
                <div className="flex flex-wrap items-center">{addr(r)}{tags(r)}<span className="ml-auto num">{r.exited ? <span className="text-mut">0</span> : <>{fmtCompact(r.balance)} <span className="text-mut">{r.pct === null ? "-" : fmtPct(r.pct)}</span></>}</span></div>
                <dl className="num mt-1 grid grid-cols-3 gap-x-2 gap-y-0.5 text-[11px]">
                  <div><dt className="text-[10px] text-mut">Invested</dt><dd>{fmtUsdCompact(r.investedUsd)}</dd></div>
                  <div><dt className="text-[10px] text-mut">{r.exited ? "Sold" : "Entry"}</dt><dd>{r.exited ? fmtUsdCompact(r.soldUsd) : r.avgEntryUsd === null ? "-" : fmtUsd(r.avgEntryUsd)}</dd></div>
                  <div><dt className="text-[10px] text-mut">Total P&L</dt><dd className={tone(r.f.totalUsd)}>{signed(r.f.totalUsd, fmtUsdCompact)} {r.f.totalPct === null ? "" : `(${fmtPct(r.f.totalPct, { sign: true })})`}</dd></div>
                  <div><dt className="text-[10px] text-mut">Realized</dt><dd className={tone(r.realizedUsd)}>{signed(r.realizedUsd, fmtUsdCompact)}</dd></div>
                  <div><dt className="text-[10px] text-mut">{r.exited ? "Last trade" : "Unrealized"}</dt><dd className={r.exited ? "" : tone(r.f.unrealizedUsd)}>{r.exited ? ago(r.lastTrade, now) : signed(r.f.unrealizedUsd, fmtUsdCompact)}</dd></div>
                  <div><dt className="text-[10px] text-mut">{r.exited ? "First trade" : "Held"}</dt><dd>{r.exited ? ago(r.firstTrade, now) : r.f.held}</dd></div>
                </dl>
                {isOpen(r) && <div onClick={(e) => e.stopPropagation()} className="mt-2 border-t border-white/[0.06] pt-2"><DeskTimeline token={token} wallet={r.address} /></div>}
              </li>
            ))}
          </ul>
          {/* wider: the full table, sticky header, scrolling body (its height is the section's) */}
          <div className="hidden overflow-auto overscroll-contain rounded-lg border border-white/[0.05] sm:block" style={{ maxHeight: "var(--desk-h, 640px)" }} data-desk-holders-table>
            <table className="w-full whitespace-nowrap text-[12px] leading-5">
              <thead className="sticky top-0 z-10 bg-[#070727]/95 backdrop-blur">
                <tr className="text-left text-[10px] text-mut">
                  <th className="sticky left-0 z-20 bg-[#070727] py-2 pl-2 pr-3 font-semibold uppercase tracking-wide">Wallet</th>
                  {col("balance") && th("balance", "Balance", "Tokens held, and the share of supply")}
                  {col("invested") && th("invested", "Invested", "Every buy at its USD value then, and the STRK it paid (STRK-quoted buys only)")}
                  {col("sold") && th("sold", "Sold", "What every sell received, USD at the time")}
                  {col("entry") && th("entry", "Avg entry", "Average buy price, and the market cap at it")}
                  {col("realized") && th("realized", "Realized")}
                  {col("unrealized") && th("unrealized", "Unrealized", "The bought tokens still held, at the price now, minus their cost")}
                  {col("total") && th("total", "Total P&L")}
                  {col("totalPct") && th("totalPct", "P&L %", "Total P&L over what it invested")}
                  {col("firstBuy") && th("firstBuy", "First buy")}
                  {col("lastTrade") && th("lastTrade", "Last trade", "Its most recent buy or sell")}
                  {col("held") && th("held", "Held", "Since it last went from zero to holding (its first buy, or its launch allocation)")}
                  {col("trades") && th("trades", "Buys / sells")}
                </tr>
              </thead>
              <tbody className="num">
                {shown.map((r) => [
                  <tr key={r.address} onClick={() => pick(r)} aria-expanded={isOpen(r)} className={`group cursor-pointer border-t border-white/[0.04] align-top hover:bg-white/[0.03] ${wallet && canonical(wallet) === canonical(r.address) ? "bg-acc/[0.06]" : ""} ${r.exited ? "text-fg/80" : ""}`} data-holder-row {...(r.exited ? { "data-holder-exited": "" } : {})}>
                    <td className="sticky left-0 z-[1] bg-[#070727] py-1.5 pl-2 pr-3 group-hover:bg-[#0c0c30]">{addr(r)}{tags(r)}</td>
                    {col("balance") && <td className="py-1.5 pr-3 text-right">{r.exited ? <span className="text-mut">0</span> : fmtCompact(r.balance)}<div className="text-[10px] text-mut">{r.exited ? "exited" : r.pct === null ? "-" : `${r.pct.toFixed(2)}%`}</div></td>}
                    {col("invested") && <td className="py-1.5 pr-3 text-right">{fmtUsdCompact(r.investedUsd)}<div className="text-[10px] text-mut">{r.investedStrk === null ? "-" : `${fmtCompact(r.investedStrk)} STRK`}</div></td>}
                    {col("sold") && <td className="py-1.5 pr-3 text-right">{fmtUsdCompact(r.soldUsd)}</td>}
                    {col("entry") && <td className="py-1.5 pr-3 text-right">{r.avgEntryUsd === null ? "-" : fmtUsd(r.avgEntryUsd)}<div className="text-[10px] text-mut">{r.entryMcapUsd === null ? "-" : `${fmtUsdCompact(r.entryMcapUsd)} mcap`}</div></td>}
                    {col("realized") && <td className={`py-1.5 pr-3 text-right ${tone(r.realizedUsd)}`}>{signed(r.realizedUsd, fmtUsdCompact)}<div className="text-[10px] text-mut">{strk(r.realizedUsd)}</div></td>}
                    {col("unrealized") && <td className={`py-1.5 pr-3 text-right ${tone(r.f.unrealizedUsd)}`} title={r.received && r.costUsd !== null ? "The bought part only: the received tokens have no cost" : undefined}>{signed(r.f.unrealizedUsd, fmtUsdCompact)}<div className="text-[10px] text-mut">{strk(r.f.unrealizedUsd)}</div></td>}
                    {col("total") && <td className={`py-1.5 pr-3 text-right ${tone(r.f.totalUsd)}`}>{signed(r.f.totalUsd, fmtUsdCompact)}</td>}
                    {col("totalPct") && <td className={`py-1.5 pr-3 text-right ${tone(r.f.totalPct)}`}>{r.f.totalPct === null ? "-" : fmtPct(r.f.totalPct, { sign: true })}</td>}
                    {col("firstBuy") && <td className="py-1.5 pr-3 text-right" title={exact(r.firstBuy)}>{ago(r.firstBuy, now)}</td>}
                    {col("lastTrade") && <td className="py-1.5 pr-3 text-right" title={exact(r.lastTrade)}>{ago(r.lastTrade, now)}</td>}
                    {col("held") && <td className="py-1.5 pr-3 text-right" title={exact(r.since)}>{r.exited ? <span className="text-mut">exited</span> : r.f.held}</td>}
                    {col("trades") && <td className="py-1.5 pr-3 text-right">{r.kind === "wallet" ? `${r.buys} / ${r.sells}` : "-"}</td>}
                  </tr>,
                  isOpen(r) ? <tr key={`${r.address}:t`} data-holder-timeline><td colSpan={span} className="bg-white/[0.015] px-3 pb-2">{<DeskTimeline token={token} wallet={r.address} />}</td></tr> : null,
                ])}
              </tbody>
            </table>
          </div>
        </>
      )}
      </>)}
    </div>
  );
}
