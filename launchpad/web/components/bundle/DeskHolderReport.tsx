"use client";
// THE HOLDER BOOK'S REPORT VIEW (owner 2026-12-12: "holders report needs to be in the dashboard" and "full holder report
// must be in the dashboard and it needs to be done automatic for all coins"). The same rows the Holder book already
// builds for whatever token is open (/api/starknet/holder-book), so every coin gets it with no setup: headline figures
// and ranked lists from lib/starknet/holderReport.ts (holderReportSummary), the CSV download beside it, and a plain-text
// "Copy summary". "Hide our wallets" and "Hide launch allocations" are the Holder book's own filters. Clicking any row
// opens that wallet's history (the desk's onWallet, as in the table). Unknown values show "-", never 0.
import { useMemo, useState, type ReactNode } from "react";
import { useToast } from "@/components/Toast";
import { canonical } from "@/lib/devWallets";
import { fmtCompact, fmtPct, fmtUsd, fmtUsdCompact } from "@/lib/format";
import { hasSold, holdText, type HolderRow } from "@/lib/starknet/holderPnl";
import { holderReportSummary, holderReportText, sortEntries, type ReportEntry, type SortKey } from "@/lib/starknet/holderReport";
import { DeskTimeline } from "@/components/bundle/DeskTimeline";
import { isDiamondHand } from "@/lib/starknet/holderCounts";

const signed = (v: number | null) => (v === null || !Number.isFinite(v) ? "-" : `${v > 0 ? "+" : v < 0 ? "-" : ""}${fmtUsdCompact(Math.abs(v))}`);
const tone = (v: number | null) => (v === null ? "text-mut" : v > 0 ? "text-up" : v < 0 ? "text-down" : "");
const n = (v: number) => v.toLocaleString("en-US");


type ListKey = "top" | "diamond" | "winners" | "losers" | "newest" | "exited" | "reentered" | "insiders";
const LISTS: { k: ListKey; label: string; hint: string }[] = [
  { k: "top", label: "Top holders", hint: "Largest balances now, wallets only (pools and contracts left out)" },
  { k: "diamond", label: "Diamond hands", hint: "Outside investors that bought, never sold and still hold (not our wallets, platform, DEV / linked or allocation-only), largest first" },
  { k: "winners", label: "Biggest winners", hint: "Highest total P&L (realized + unrealized), holders and past investors" },
  { k: "losers", label: "Biggest losers", hint: "Lowest total P&L (realized + unrealized), holders and past investors" },
  { k: "newest", label: "Newest holders", hint: "Holding now, most recent hold start first" },
  { k: "exited", label: "Left holders", hint: "Traded this token and hold none now, most recent last trade first" },
  { k: "reentered", label: "Re-entered", hint: "Sold out (95% or more) and bought again" },
  { k: "insiders", label: "Insiders / allocations", hint: "DEV, linked and launch-allocation wallets, the ones that sold the most first" },
];

export function DeskHolderReport({ token, symbol, rows, priceUsd, supply, mine, insiders, creator, hideOurs, setHideOurs, hideAllocations, setHideAllocations, wallet, onWallet, walletCell, onCsv, scope }: {
  token: string; symbol?: string; rows: readonly HolderRow[]; priceUsd: number; supply: number;
  mine: ReadonlySet<string>; insiders: ReadonlySet<string>; creator?: string;
  hideOurs: boolean; setHideOurs: (v: boolean) => void; hideAllocations: boolean; setHideAllocations: (v: boolean) => void;
  wallet: string | null; onWallet: (a: string | null) => void;
  /** the Holder book's wallet cell: real address (short), copy, and its tags (desk, DEV / linked, allocation, pump.fun @user) */
  walletCell: (r: HolderRow) => ReactNode;
  onCsv: () => void;
  /** the Holder book's coverage line (what the figures were built from) */
  scope: ReactNode;
}) {
  const toast = useToast();
  const [list, setList] = useState<ListKey>("top");
  const [allTop, setAllTop] = useState(false);
  // owner 2026-12-13 "hide those who sold": every list but Left holders drops wallets that sold any amount (insiders stay)
  const [hideSellers, setHideSellers] = useState(false);
  const now = Math.floor(Date.now() / 1000);
  const minute = Math.floor(now / 60);
  const rep = useMemo(
    () => holderReportSummary(rows, { priceUsd, nowSec: minute * 60, key: canonical, mine, insiders, creator, supply, hideOurs, hideAllocations, list: 50 }),
    [rows, priceUsd, minute, mine, insiders, creator, supply, hideOurs, hideAllocations],
  );
  const f = rep.figures;
  const filters = [hideOurs ? "our wallets hidden" : "", hideAllocations ? "launch allocations hidden" : ""].filter(Boolean);

  const copy = () => {
    const text = holderReportText(rep, { token, symbol, nowSec: Math.floor(Date.now() / 1000), filters });
    void navigator.clipboard?.writeText(text).then(() => toast({ kind: "ok", text: "Holder report summary copied" })).catch(() => toast({ kind: "err", text: "Couldn't copy: the browser blocked the clipboard" }));
  };

  const cell = (label: string, v: string, title: string, cls = "") => (
    <div className="min-w-0 rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-1.5" title={title}>
      <dt className="text-[10px] uppercase tracking-wide text-mut">{label}</dt>
      <dd className={`num text-[13px] font-semibold ${cls}`}>{v}</dd>
    </div>
  );
  const chip = (on: boolean, set: (v: boolean) => void, label: string, data: string) => (
    <button type="button" aria-pressed={on} onClick={() => set(!on)} className={`inline-flex min-h-11 items-center rounded-full border px-3 font-semibold transition sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${on ? "border-acc/50 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`} {...{ [`data-report-filter-${data}`]: "" }}>{label}</button>
  );
  const btn = "inline-flex min-h-11 items-center rounded-full border px-2.5 text-[11px] font-semibold transition disabled:opacity-40 sm:min-h-7 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc";

  // diamond hands (owner 2026-12-12): bought, never sold, still holding, and not ours / platform / insiders
  const isDiamond = (r: HolderRow) => isDiamondHand(r, { key: canonical, mine, insiders, creator });
  const diamonds = useMemo(() => rep.top.filter((e) => isDiamond(e.row)), [rep, mine, insiders, creator]); // eslint-disable-line react-hooks/exhaustive-deps
  const keepRow = (k: ListKey) => (e: ReportEntry) => !hideSellers || k === "exited" || k === "insiders" || !hasSold(e.row) || insiders.has(canonical(e.row.address));
  const listOf = (k: ListKey): ReportEntry[] => (k === "diamond" ? diamonds : rep[k]).filter(keepRow(k));
  const count = (k: ListKey) => listOf(k).length;
  const [sort, setSort] = useState<{ k: SortKey; dir: "desc" | "asc" } | null>(null);
  const base = sort ? sortEntries(listOf(list), sort.k, sort.dir, minute * 60) : listOf(list);
  const entries: ReportEntry[] = list === "top" && !allTop ? base.slice(0, 50) : base;
  const cycle = (k: SortKey) => setSort((c) => (c?.k !== k ? { k, dir: "desc" } : c.dir === "desc" ? { k, dir: "asc" } : null));
  const th = (k: SortKey, label: string, title?: string) => (
    <th className="py-2 pr-3 text-right font-semibold" aria-sort={sort?.k === k ? (sort.dir === "desc" ? "descending" : "ascending") : "none"} title={title}>
      <button type="button" onClick={() => cycle(k)} data-holder-sort={k}
        className={`inline-flex min-h-11 items-center gap-1 uppercase tracking-wide hover:text-fg sm:min-h-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${sort?.k === k ? "text-acc" : ""}`}>
        {label}<span aria-hidden className="w-2 text-[9px]">{sort?.k === k ? (sort.dir === "desc" ? "\u25BC" : "\u25B2") : ""}</span>
      </button>
    </th>
  );
  const isOpen = (e: ReportEntry) => !!wallet && canonical(wallet) === canonical(e.row.address);
  const pick = (e: ReportEntry) => onWallet(isOpen(e) ? null : e.row.address);
  const held = (e: ReportEntry) => (e.row.exited || !(e.row.balance > 0) ? <span className="text-mut">exited</span> : e.f.held);
  const empty: Record<ListKey, string> = {
    top: "No wallet holds this token with these filters.", winners: "No wallet with a known profit yet.", losers: "No wallet with a known loss yet.",
    diamond: "No outside investor has held without selling yet.", newest: "No holder with a known hold start.", exited: "No investor has fully exited.", reentered: "No wallet has sold out and come back.",
    insiders: "No DEV, linked or allocation wallet in this book.",
  };

  return (
    <div className="space-y-2" data-holder-report-view>
      {/* HEADLINE FIGURES */}
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7" data-holder-report-figures>
        {cell("Holders now", n(f.holdersNow), "Wallets holding this token now (pools and contracts not counted)")}
        {cell("Unflagged left", n(f.unflaggedNow), "Holding now, bought it, and not ours, platform, DEV / linked, allocation-only or received-only")}
        {cell("New 24h / 7d", `${n(f.new24h)} / ${n(f.new7d)}`, "Holding now, and their hold started in the last 24 hours / 7 days")}
        {cell("Fully exited", `${n(f.exited)}${f.exited24h ? ` (${n(f.exited24h)} today)` : ""}`, "Traded this token and hold none now; today = last trade in the last 24 hours")}
        {cell("Re-entered", n(f.reentered), "Sold out (95% or more) and bought again")}
        {cell("pump.fun holders", n(f.pumpNow), "pump.fun Starknet accounts holding now")}
        {cell("Top 10 / top 50", `${fmtPct(f.top10Pct)} / ${fmtPct(f.top50Pct)}`, "Share of supply held by the 10 / 50 largest wallets (pools and contracts excluded)")}
        {cell("Outside invested", `${fmtUsdCompact(f.investedUsd)}${f.investedUnknown ? ` +${n(f.investedUnknown)}?` : ""}`, `Every buy of the ${n(f.investors)} outside investors (holding or exited), USD at the time${f.investedUnknown ? `; ${n(f.investedUnknown)} with an unknown value are not counted` : ""}`)}
        {cell("Outside realized", signed(f.realizedUsd), "What outside investors' sells received minus their average cost", tone(f.realizedUsd))}
        {cell("Outside unrealized", signed(f.unrealizedUsd), "Outside investors' bought tokens still held, at the price now, minus their cost", tone(f.unrealizedUsd))}
        {cell("Outside total P&L", `${signed(f.totalUsd)}${f.pnlUnknown ? ` +${n(f.pnlUnknown)}?` : ""}`, `Realized + unrealized${f.pnlUnknown ? `; ${n(f.pnlUnknown)} wallets with an unknown P&L are not counted` : ""}`, tone(f.totalUsd))}
        {cell("In profit", f.inProfitPct === null ? "-" : `${fmtPct(f.inProfitPct)} (${n(f.inProfit)}/${n(f.pnlKnown)})`, "Outside holders now whose total P&L is above zero, out of those whose P&L is known")}
        {cell("Median hold", f.medianHoldSec === null ? "-" : holdText(f.medianHoldSec), "Median time outside holders have held since their hold started")}
        {cell("Outside investors", n(f.investors), "Wallets that bought and are not ours, platform, DEV / linked or received-only, holding or exited")}
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        {chip(hideOurs, setHideOurs, "Hide our wallets", "ours")}
        {chip(hideAllocations, setHideAllocations, "Hide launch allocations", "allocations")}
        <button type="button" onClick={onCsv} disabled={!rows.length} data-holder-report title="Every holder and past investor of this token, with invested, entry, P&L and hold time (CSV, opens in any spreadsheet)"
          className={`${btn} border-[#EC796B]/40 text-[#EC796B] hover:bg-[#EC796B]/10`}>Download full holder report</button>
        <button type="button" onClick={copy} disabled={!rows.length} data-holder-report-copy title="Copy these figures and the top of each list as plain text"
          className={`${btn} border-acc/40 text-acc hover:bg-acc/10`}>Copy summary</button>
      </div>
      <p className="text-[11px] text-mut" data-holder-report-scope>{scope} Click a wallet to open its history.</p>

      {/* RANKED LISTS */}
      <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="tablist" aria-label="Holder report lists" data-holder-report-tabs>
        <button type="button" aria-pressed={hideSellers} onClick={() => setHideSellers(!hideSellers)} data-holder-hide-sellers
          title="Hide every wallet that sold any amount (Left holders and Insiders lists are not filtered; DEV / linked stay visible)"
          className={`inline-flex min-h-11 shrink-0 items-center rounded-full border px-3 text-[11px] font-semibold transition sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${hideSellers ? "border-down/50 bg-down/10 text-down" : "border-white/10 text-mut hover:text-fg"}`}>
          Hide sellers
        </button>
        {LISTS.map((l) => (
          <button key={l.k} type="button" role="tab" aria-selected={list === l.k} title={l.hint} onClick={() => setList(l.k)}
            className={`inline-flex min-h-11 shrink-0 items-center rounded-full border px-3 text-[11px] font-semibold transition sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${list === l.k ? "border-acc/50 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>
            {l.label} <span className="num ml-1 text-mut">{n(count(l.k))}</span>
          </button>
        ))}
      </div>

      {wallet && (
        <div className="rounded-lg border border-acc/30 bg-white/[0.015] px-3 py-2" data-holder-report-history>
          <div className="mb-1 flex items-center justify-between text-[11px]">
            <span className="font-semibold text-fg">Wallet history</span>
            <button type="button" onClick={() => onWallet(null)} className="inline-flex min-h-11 items-center text-acc hover:underline sm:min-h-0">Close</button>
          </div>
          <DeskTimeline token={token} wallet={wallet} />
        </div>
      )}

      {!entries.length ? (
        <p className="py-6 text-center text-mut" data-holder-report-empty>{empty[list]}</p>
      ) : (
        <div className="overflow-auto overscroll-contain rounded-lg border border-white/[0.05]" style={{ maxHeight: "var(--desk-h, 640px)" }} data-holder-report-list={list}>
          <table className="w-full min-w-[860px] whitespace-nowrap text-[12px] leading-5">
            <thead className="sticky top-0 z-10 bg-[#070727]/95 text-left text-[10px] uppercase tracking-wide text-mut backdrop-blur">
              <tr>
                <th className="py-2 pl-2 pr-2 text-right font-semibold">#</th>
                <th className="sticky left-0 z-20 bg-[#070727] py-2 pr-3 font-semibold">Wallet</th>
                {th("balance", "Balance")}
                {th("invested", "Invested")}
                {th("sold", "Sold", "Tokens it sold, and what the sells received (USD at the time)")}
                {th("entry", "Avg entry")}
                {th("pnl", "Total P&L")}
                {th("held", "Held")}
              </tr>
            </thead>
            <tbody className="num">
              {entries.map((e, i) => (
                <tr key={e.row.address} onClick={() => pick(e)} aria-expanded={isOpen(e)} data-holder-report-row
                  className={`group h-11 cursor-pointer border-t border-white/[0.04] align-middle hover:bg-white/[0.03] sm:h-auto ${isOpen(e) ? "bg-acc/[0.06]" : isDiamond(e.row) ? "bg-[#7DD3FC]/[0.06]" : ""}`} data-diamond={isDiamond(e.row) ? "1" : undefined}>
                  <td className="py-1.5 pl-2 pr-2 text-right text-mut">{i + 1}</td>
                  <td className={`sticky left-0 z-[1] py-1.5 pr-3 group-hover:bg-[#0c0c30] ${isDiamond(e.row) ? "bg-[#0a1430] shadow-[inset_2px_0_0_#7DD3FC]" : "bg-[#070727]"}`}>{walletCell(e.row)}{isDiamond(e.row) && <span className="ml-1 rounded border border-[#7DD3FC]/40 bg-[#7DD3FC]/10 px-1 text-[10px] font-semibold text-[#7DD3FC]" title="Diamond hands: bought, never sold, still holding. Not one of our wallets, the platform, DEV / linked or allocation-only." data-diamond-tag>Diamond hands</span>}</td>
                  <td className="py-1.5 pr-3 text-right">{e.row.exited || !(e.row.balance > 0) ? <span className="text-mut">0</span> : fmtCompact(e.row.balance)}<div className="text-[10px] text-mut">{e.row.exited || !(e.row.balance > 0) ? "exited" : fmtPct(e.pct)}</div></td>
                  <td className="py-1.5 pr-3 text-right">{fmtUsdCompact(e.row.investedUsd)}</td>
                  <td className="py-1.5 pr-3 text-right" data-sold>{e.row.sold > 0 ? fmtCompact(e.row.sold) : e.row.kind === "wallet" && e.row.sells === 0 ? <span className="text-mut">0</span> : "-"}<div className="text-[10px] text-mut">{e.row.sold > 0 ? `${fmtUsdCompact(e.row.soldUsd)}${e.row.bought > 0 ? ` · ${fmtPct(Math.min(100, (e.row.sold / e.row.bought) * 100))} of bought` : ""}` : e.row.sells === 0 ? "never sold" : "-"}</div></td>
                  <td className="py-1.5 pr-3 text-right">{e.row.avgEntryUsd === null ? "-" : fmtUsd(e.row.avgEntryUsd)}<div className="text-[10px] text-mut">{e.row.entryMcapUsd === null ? "-" : `${fmtUsdCompact(e.row.entryMcapUsd)} mcap`}</div></td>
                  <td className={`py-1.5 pr-3 text-right ${tone(e.f.totalUsd)}`}>{signed(e.f.totalUsd)}<div className="text-[10px] text-mut">{e.f.totalPct === null ? "-" : fmtPct(e.f.totalPct, { sign: true })}</div></td>
                  <td className="py-1.5 pr-3 text-right">{held(e)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list === "top" && rep.top.length > 50 && (
        <button type="button" onClick={() => setAllTop(!allTop)} className={`${btn} border-white/10 text-mut hover:text-fg`} data-holder-report-all>
          {allTop ? "Show top 50" : `Show all ${n(rep.top.length)} holders`}
        </button>
      )}
    </div>
  );
}
