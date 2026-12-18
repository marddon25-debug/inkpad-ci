// FULL HOLDER REPORT (owner 2026-12-12: "full holder report must be in the dashboard and it needs to be done automatic
// for all coins"). The Holder book already builds every token's holders from its transfers; this turns any token's
// rows into a downloadable CSV with the same figures: real wallet, tags, balance, invested, entry, realized /
// unrealized / total P&L, first buy, last trade, hold time; pump.fun accounts (how known, and pump.fun's public username
// and linked EVM / Solana wallet when it answered). Unknown = empty cell, never 0.
import { holderCounts, isFlagged } from "./holderCounts";
import { filterRows, holdText, rowFigures, type HolderRow, type RowFigures } from "./holderPnl";
import { pumpLabel } from "./pumpFun";
import { DASH, fmtCompact, fmtPct, fmtUsdCompact } from "../format";

const COLS = ["rank", "wallet", "status", "tags", "balance", "pct_supply", "value_usd", "invested_usd", "sold_usd", "avg_entry_usd", "entry_mcap_usd", "realized_usd", "unrealized_usd", "total_pnl_usd", "total_pnl_pct", "buys", "sells", "first_buy_utc", "last_trade_utc", "held", "reentries", "pump_fun", "pump_fun_user", "pump_fun_evm", "pump_fun_solana"] as const;

const cell = (v: unknown): string => {
  if (v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v))) return "";
  const s = typeof v === "number" ? String(Math.round(v * 1e6) / 1e6) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const iso = (t: number | null) => (t === null ? null : new Date(t * 1000).toISOString().replace(".000Z", "Z"));

export function holderReportCsv(rows: readonly HolderRow[], o: { token: string; symbol?: string; priceUsd: number; nowSec: number; key: (a: string) => string; mine: ReadonlySet<string>; insiders: ReadonlySet<string> }): string {
  const sorted = [...rows].sort((a, b) => b.balance - a.balance);
  const out: string[] = [
    `# STARKPad holder report,${cell(o.symbol ?? "")},${o.token},price_usd ${cell(o.priceUsd > 0 ? o.priceUsd : null)},${iso(o.nowSec)}`,
    COLS.join(","),
  ];
  let rank = 0;
  for (const r of sorted) {
    const k = o.key(r.address);
    const f = rowFigures(r, o.priceUsd, o.nowSec);
    const tags = [
      r.kind !== "wallet" ? (r.label || r.kind) : "",
      r.platform ? "platform" : "", o.mine.has(k) ? "desk" : "", o.insiders.has(k) ? "dev/linked" : "",
      r.allocation > 0 ? "allocation" : "", r.receivedOnly ? "received-only" : "", r.pumpFun ? "pump.fun" : "",
    ].filter(Boolean).join(" ");
    const status = r.exited || !(r.balance > 0) ? "exited" : isFlagged(r, o) ? "holder (flagged)" : "holder";
    out.push([
      r.balance > 0 ? ++rank : "", r.address, status, tags, r.balance, r.pct, f.valueUsd, r.investedUsd, r.soldUsd, r.avgEntryUsd, r.entryMcapUsd,
      r.realizedUsd, f.unrealizedUsd, f.totalUsd, f.totalPct, r.buys, r.sells, iso(r.firstBuy), iso(r.lastTrade), f.held, r.reentries,
      r.pumpFun ? ({ class: "account class", trade: "pump.fun trade", pool: "pump.fun pool event" } as const)[r.pumpFun.how] : "", r.pumpFun?.username ?? "", r.pumpFun?.evm ?? "", r.pumpFun?.svm ?? "",
    ].map(cell).join(","));
  }
  return out.join("\n") + "\n";
}

// ON-SCREEN HOLDER REPORT (owner 2026-12-12: "holders report needs to be in the dashboard"). The same rows as the CSV,
// turned into the Holder book's Report view: headline figures and ranked lists, for whatever token is open. Pure, no
// read of its own. The desk's "Hide our wallets" / "Hide launch allocations" go through filterRows (an insider is never
// hidden by anything but "Hide our wallets", as in the table). Unknown = null, never 0.
// "Outside investors" = wallets that bought and are not flagged (isFlagged: ours, platform, DEV / linked, received-only,
// pools / contracts), holding or exited.

export interface ReportOptions {
  priceUsd: number; nowSec: number; key: (a: string) => string;
  mine: ReadonlySet<string>; insiders: ReadonlySet<string>;
  /** the launch creator: an insider that isn't it is "linked", as in the table */
  creator?: string;
  /** whole-token supply; when unknown the rows' own pct is used */
  supply?: number;
  hideOurs?: boolean; hideAllocations?: boolean;
  /** how long each ranked list is (the top holders list is always complete) */
  list?: number;
}

export interface ReportEntry {
  row: HolderRow;
  f: RowFigures;
  /** plain tags, in display order: desk, platform, DEV / linked, allocation, received, pump.fun, re-entered xN, exited */
  tags: string[];
  /** pump.fun's public profile ("@user, EVM 0x12…") or null */
  pump: string | null;
  /** share of supply, null when unknown */
  pct: number | null;
}

export interface ReportFigures {
  holdersNow: number; unflaggedNow: number; new24h: number; new7d: number;
  exited: number; exited24h: number; reentered: number; pumpNow: number;
  top10Pct: number | null; top50Pct: number | null;
  /** outside investors (holding or exited) */
  investors: number;
  investedUsd: number | null; investedUnknown: number;
  realizedUsd: number | null; unrealizedUsd: number | null; totalUsd: number | null; pnlUnknown: number;
  /** outside holders now in profit (total P&L > 0), out of those whose total is known */
  inProfit: number; pnlKnown: number; inProfitPct: number | null;
  medianHoldSec: number | null;
}

export interface HolderReport {
  figures: ReportFigures;
  top: ReportEntry[]; winners: ReportEntry[]; losers: ReportEntry[]; newest: ReportEntry[];
  exited: ReportEntry[]; reentered: ReportEntry[]; insiders: ReportEntry[];
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const holding = (r: HolderRow) => !r.exited && r.balance > 0;

export function holderReportSummary(rows: readonly HolderRow[], o: ReportOptions): HolderReport {
  const n = o.list ?? 20;
  const supply = o.supply && o.supply > 0 ? o.supply : 0;
  // one row per wallet (first wins), pools and contracts out, then the desk's own filters
  const seen = new Set<string>();
  const uniq = rows.filter((r) => { const k = o.key(r.address); if (seen.has(k)) return false; seen.add(k); return r.kind === "wallet"; });
  const kept = filterRows(uniq, { mine: o.mine, insiders: o.insiders, creator: o.creator ?? null, hideOurs: !!o.hideOurs, hideAllocations: !!o.hideAllocations, hideReceived: false, hideContracts: true, minBalance: 0, minInvestedUsd: 0, key: o.key });
  const creator = o.creator ? o.key(o.creator) : "";
  const entry = (r: HolderRow): ReportEntry => {
    const k = o.key(r.address);
    const tags = [
      o.mine.has(k) ? "desk" : "", r.platform ? "platform" : "",
      o.insiders.has(k) ? (creator && k !== creator ? "linked" : "DEV") : "",
      r.allocation > 0 ? "allocation" : r.receivedOnly ? "received" : "",
      r.pumpFun ? "pump.fun" : "", r.reentries > 0 ? `re-entered x${r.reentries}` : "", r.exited || !(r.balance > 0) ? "exited" : "",
    ].filter(Boolean);
    const pl = r.pumpFun ? pumpLabel(r.pumpFun).replace(/^pump\.fun(: )?/, "") : "";
    const pct = !holding(r) ? 0 : supply ? (r.balance / supply) * 100 : r.pct;
    return { row: r, f: rowFigures(r, o.priceUsd, o.nowSec), tags, pump: pl || null, pct };
  };
  const all = kept.map(entry);
  const c = holderCounts(kept, o);
  const holders = all.filter((e) => holding(e.row)).sort((a, b) => b.row.balance - a.row.balance);
  const share = (k: number): number | null => {
    if (!holders.length) return null;
    let s = 0;
    for (const e of holders.slice(0, k)) { if (e.pct === null) return null; s += e.pct; }
    return s;
  };
  const outside = all.filter((e) => e.row.buys > 0 && !isFlagged(e.row, o));
  let inv = 0, invKnown = 0, invUnknown = 0, real = 0, unreal = 0, tot = 0, pnlKnownAll = 0, pnlUnknown = 0;
  for (const e of outside) {
    if (e.row.investedUsd === null) invUnknown++; else { inv += e.row.investedUsd; invKnown++; }
    if (e.f.totalUsd === null) { pnlUnknown++; continue; }
    pnlKnownAll++; tot += e.f.totalUsd; real += e.row.realizedUsd ?? 0; unreal += e.f.unrealizedUsd ?? 0;
  }
  const outsideNow = outside.filter((e) => holding(e.row));
  const known = outsideNow.filter((e) => e.f.totalUsd !== null);
  const inProfit = known.filter((e) => (e.f.totalUsd as number) > 0).length;
  const holds = outsideNow.filter((e) => e.row.since !== null).map((e) => o.nowSec - (e.row.since as number)).filter((s) => s >= 0);
  const figures: ReportFigures = {
    holdersNow: c.holdersNow, unflaggedNow: c.unflaggedNow, new24h: c.new24h, new7d: c.new7d,
    exited: c.exited, exited24h: c.exited24h, reentered: c.reentered, pumpNow: c.pumpNow,
    top10Pct: share(10), top50Pct: share(50),
    investors: outside.length,
    investedUsd: invKnown ? inv : null, investedUnknown: invUnknown,
    realizedUsd: pnlKnownAll ? real : null, unrealizedUsd: pnlKnownAll ? unreal : null, totalUsd: pnlKnownAll ? tot : null, pnlUnknown,
    inProfit, pnlKnown: known.length, inProfitPct: known.length ? (inProfit / known.length) * 100 : null,
    medianHoldSec: median(holds),
  };
  const traded = (e: ReportEntry) => e.row.buys + e.row.sells > 0;
  const gone = (e: ReportEntry) => !holding(e.row) && traded(e);
  const byLast = (a: ReportEntry, b: ReportEntry) => (b.row.lastTrade ?? 0) - (a.row.lastTrade ?? 0);
  return {
    figures,
    top: holders,
    winners: all.filter((e) => e.f.totalUsd !== null && e.f.totalUsd > 0).sort((a, b) => (b.f.totalUsd as number) - (a.f.totalUsd as number)).slice(0, n),
    losers: all.filter((e) => e.f.totalUsd !== null && e.f.totalUsd < 0).sort((a, b) => (a.f.totalUsd as number) - (b.f.totalUsd as number)).slice(0, n),
    newest: holders.filter((e) => e.row.since !== null).sort((a, b) => (b.row.since as number) - (a.row.since as number)).slice(0, n),
    exited: all.filter(gone).sort(byLast).slice(0, n),
    reentered: all.filter((e) => e.row.reentries > 0).sort(byLast).slice(0, n),
    // insiders and allocation wallets, the ones that sold the most first
    insiders: all.filter((e) => o.insiders.has(o.key(e.row.address)) || e.row.allocation > 0)
      .sort((a, b) => b.row.sold - a.row.sold || (b.row.soldUsd ?? 0) - (a.row.soldUsd ?? 0) || b.row.balance - a.row.balance).slice(0, n),
  };
}

/** The report as plain text ("Copy summary"). Unknown = "-". */
export function holderReportText(rep: HolderReport, o: { token: string; symbol?: string; nowSec: number; filters?: string[] }): string {
  const f = rep.figures;
  const int = (v: number) => v.toLocaleString("en-US");
  const sgn = (v: number | null) => (v === null ? DASH : `${v > 0 ? "+" : ""}${fmtUsdCompact(v)}`);
  const line = (e: ReportEntry, i: number) =>
    `${i + 1}. ${e.row.address}${e.tags.length ? ` [${e.tags.join(", ")}]` : ""}${e.pump ? ` (pump.fun ${e.pump})` : ""}: bal ${holding(e.row) ? fmtCompact(e.row.balance) : "0"} (${fmtPct(e.pct)}), invested ${fmtUsdCompact(e.row.investedUsd)}, P&L ${sgn(e.f.totalUsd)}, held ${e.f.held}`;
  const block = (title: string, es: ReportEntry[], k = 10) => (es.length ? [``, `${title}:`, ...es.slice(0, k).map(line)] : []);
  return [
    `STARKPad holder report: ${o.symbol ? `${o.symbol} ` : ""}${o.token}`,
    `As of ${new Date(o.nowSec * 1000).toISOString().replace(".000Z", "Z")}${o.filters?.length ? ` (${o.filters.join(", ")})` : ""}`,
    ``,
    `Holders now: ${int(f.holdersNow)} (unflagged investors left: ${int(f.unflaggedNow)})`,
    `New holders: ${int(f.new24h)} in 24h, ${int(f.new7d)} in 7d`,
    `Fully exited: ${int(f.exited)} (${int(f.exited24h)} today) · re-entered: ${int(f.reentered)} · pump.fun holders: ${int(f.pumpNow)}`,
    `Top 10 hold ${fmtPct(f.top10Pct)} of supply, top 50 hold ${fmtPct(f.top50Pct)} (wallets only, pools excluded)`,
    `Outside investors: ${int(f.investors)} · invested ${fmtUsdCompact(f.investedUsd)}${f.investedUnknown ? ` (+${f.investedUnknown} unknown)` : ""}`,
    `Their P&L: realized ${sgn(f.realizedUsd)}, unrealized ${sgn(f.unrealizedUsd)}, total ${sgn(f.totalUsd)}${f.pnlUnknown ? ` (+${f.pnlUnknown} unknown)` : ""}`,
    `Outside holders in profit: ${f.inProfitPct === null ? DASH : `${fmtPct(f.inProfitPct)} (${int(f.inProfit)} of ${int(f.pnlKnown)})`} · median hold ${f.medianHoldSec === null ? DASH : holdText(f.medianHoldSec)}`,
    ...block("Top holders", rep.top),
    ...block("Biggest winners", rep.winners, 5),
    ...block("Biggest losers", rep.losers, 5),
    ...block("Insiders / DEV / allocations", rep.insiders, 10),
  ].join("\n") + "\n";
}

// owner 2026-12-13: click a column to sort high to low, again for low to high, a third time back to the list order.
// Unknown values ("-") always go last, whichever way it sorts.
export type SortKey = "balance" | "invested" | "sold" | "entry" | "pnl" | "held";
export const sortValue = (e: ReportEntry, k: SortKey, nowSec: number): number | null => {
  const r = e.row;
  const fin = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : v);
  if (k === "balance") return r.exited || !(r.balance > 0) ? 0 : r.balance;
  if (k === "invested") return fin(r.investedUsd);
  if (k === "sold") return r.sold > 0 ? fin(r.soldUsd) ?? 0 : r.sells === 0 ? 0 : null;
  if (k === "entry") return fin(r.avgEntryUsd);
  if (k === "pnl") return fin(e.f.totalUsd);
  return r.exited || !(r.balance > 0) || r.since === null ? null : nowSec - r.since;
};
export function sortEntries(list: readonly ReportEntry[], k: SortKey, dir: "desc" | "asc", nowSec: number): ReportEntry[] {
  return list
    .map((e, i) => ({ e, i, v: sortValue(e, k, nowSec) }))
    .sort((a, b) => (a.v === null ? (b.v === null ? a.i - b.i : 1) : b.v === null ? -1 : a.v === b.v ? a.i - b.i : dir === "desc" ? b.v - a.v : a.v - b.v))
    .map((x) => x.e);
}
