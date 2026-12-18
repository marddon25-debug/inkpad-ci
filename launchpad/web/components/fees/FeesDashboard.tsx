"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtFeeUsd, fmtRaw, groupByCreator, lpStateText, paidText, type ChainFees, type CreatorGroup, type FeeRow } from "@/lib/fees";
import { shortAddr } from "@/lib/format";
import { CollectButton, DistributeButton } from "@/components/fees/FeeActions";
import { Skeleton } from "@/components/ui";
import { Refresh } from "@/components/icons";
import dynamic from "next/dynamic";

// Owner-only bulk collect (renders nothing for anyone else); TonConnect loads only inside it.
const BulkCollect = dynamic(() => import("@/components/fees/BulkCollect").then((m) => m.BulkCollect), { ssr: false });

interface ChainEntry { key: string; label: string; kind: "evm" | "starknet" | "other"; live: boolean; note?: string }
type SortKey = "token" | "lp" | "creator" | "paid" | "platform" | "total";

const POLL_MS = 60_000;

/** LP total in USD for sorting: creator + platform + holders, null when unread. */
const lpUsd = (r: FeeRow) => (r.lp.usd.creator === null || r.lp.usd.platform === null || r.lp.usd.holders === null ? null : r.lp.usd.creator + r.lp.usd.platform + r.lp.usd.holders);
/** Paid to date counts only once its history is synced: syncing sorts with unread, last. */
const paidUsd = (r: FeeRow) => (r.paid.state === "synced" ? r.paid.creatorUsd : null);

function sortValue(r: FeeRow, k: SortKey): number | string | null {
  switch (k) {
    case "token": return r.symbol.toLowerCase();
    case "lp": return lpUsd(r);
    case "creator": return r.creatorUsd;
    case "paid": return paidUsd(r);
    case "platform": return r.platformUsd;
    default: return r.totalUsd;
  }
}

function byKey<T>(xs: T[], v: (x: T) => number | string | null, desc: boolean): T[] {
  return [...xs].sort((a, b) => {
    const x = v(a), y = v(b);
    // Unread / syncing sorts last either way: it is not a small number.
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    const c = typeof x === "string" ? x.localeCompare(String(y)) : x - (y as number);
    return desc ? -c : c;
  });
}

function Usd({ v, title }: { v: number | null; title?: string }) {
  return <span className={clsx("num tabular-nums", v === null ? "text-warn" : v > 0 ? "text-fg" : "text-mut")} title={v === null ? "Unread: this could not be read. It is not zero." : title}>{fmtFeeUsd(v)}</span>;
}

function LpCell({ r }: { r: FeeRow }) {
  const lp = r.lp;
  if (lp.state !== "ok") return !lpStateText(lp.state) ? null : <span className={clsx("text-xs", lp.state === "unread" ? "text-warn" : "text-mut")} title={lp.note}>{lpStateText(lp.state)}</span>;
  return (
    <div className="text-xs leading-tight" title={[lp.splitNote, lp.note].filter(Boolean).join(". ")}>
      <Usd v={lpUsd(r)} />
      <div className="text-[11px] text-mut">{lp.amounts.map((a) => `${fmtRaw(a.raw, a.decimals)} ${a.symbol}`).join(" + ")}</div>
      {lp.creatorTo && lp.creatorTo !== "creator" && <div className="text-[11px] text-acc">Creator share to {lp.creatorTo === "community" ? "holders" : "a new receiver"}</div>}
    </div>
  );
}

/** Pending to collect: the creator's LP share, undistributed creator tax in the vault, escrow. */
function PendingCell({ r }: { r: FeeRow }) {
  const parts: string[] = [];
  if (r.lp.state === "ok") parts.push(`LP ${fmtFeeUsd(r.lp.usd.creator)}`);
  if (r.creator.vault) parts.push(`vault ${fmtFeeUsd(r.creator.vault.creatorUsd)}`);
  if (r.creator.escrow && (r.creator.escrow.usd ?? 1) > 0) parts.push(`escrow ${fmtFeeUsd(r.creator.escrow.usd)}`);
  const hold = r.creator.holdersUnclaimed;
  return (
    <div className="text-xs leading-tight">
      <Usd v={r.creatorUsd} />
      {parts.length > 1 && <div className="text-[11px] text-mut">{parts.join(" · ")}</div>}
      {hold && (hold.usd ?? 1) > 0 && <div className="text-[11px] text-mut" title="Holder rewards booked and not claimed yet">holders unclaimed {fmtFeeUsd(hold.usd)}</div>}
    </div>
  );
}

/** Paid to the creator to date, from the fee-history indexer. Never a partial number. */
function PaidCell({ r }: { r: FeeRow }) {
  const p = r.paid;
  if (p.state !== "synced") return <span className={clsx("text-xs", p.state === "unread" ? "text-warn" : "text-mut")} title={p.note || undefined}>{paidText(p)}</span>;
  const amts = p.creator.filter((a) => a.raw !== "0");
  return (
    <div className="text-xs leading-tight" title={p.note}>
      <Usd v={p.creatorUsd} title={p.note} />
      {amts.length > 0 && <div className="text-[11px] text-mut">{amts.map((a) => `${fmtRaw(a.raw, a.decimals)} ${a.symbol}`).join(" + ")}</div>}
    </div>
  );
}

function PlatformCell({ r }: { r: FeeRow }) {
  const esc = r.platform.escrow;
  const got = r.paid.state === "synced" ? r.paid.platformLpUsd : undefined;
  return (
    <div className="text-xs leading-tight">
      <Usd v={r.platformUsd} />
      {esc && (esc.usd ?? 1) > 0 && <div className="text-[11px] text-mut">escrow {fmtFeeUsd(esc.usd)}</div>}
      {got !== undefined && (got ?? 1) > 0 && <div className="text-[11px] text-mut" title="The platform's LP fee share already collected">received {fmtFeeUsd(got)}</div>}
    </div>
  );
}

function ChainTable({ entry, sort, desc, onSort, onData, hidden }: { entry: ChainEntry; sort: SortKey; desc: boolean; onSort: (k: SortKey) => void; onData: (key: string, d: ChainFees | null) => void; hidden: boolean }) {
  const q = usePoll<ChainFees>(entry.kind === "other" && !entry.live ? null : withBase(`/api/fees?chain=${entry.key}`), { every: POLL_MS, stamp: (d) => d?.at ?? 0 });
  const d = q.data;
  useEffect(() => { onData(entry.key, d); }, [d, entry.key, onData]);
  const rows = useMemo(() => (d ? byKey(d.rows, (r) => sortValue(r, sort), desc) : []), [d, sort, desc]);
  const chainId = d?.chainId;
  if (hidden) return null;

  const head = (k: SortKey, label: string, right = true) => (
    <th className={clsx("px-2 py-1.5 font-medium", right && "text-right")}>
      <button type="button" onClick={() => onSort(k)} className={clsx("hover:text-fg", sort === k && "text-fg")}>
        {label}{sort === k ? (desc ? " ↓" : " ↑") : ""}
      </button>
    </th>
  );

  const offline = entry.kind === "other" && !entry.live;
  const hist = d?.history;
  const paidOn = !!d?.historyEnabled;
  return (
    <section className="glass p-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-base font-bold">{entry.label}</h2>
        {offline ? (
          <span className="text-xs text-mut">No launches yet{entry.note ? ` · ${entry.note}` : ""}</span>
        ) : d && d.rows.length ? (
          <span className="text-xs text-mut">
            Pending <b className="text-fg">{fmtFeeUsd(d.totals.totalUsd)}</b> · creator {fmtFeeUsd(d.totals.creatorUsd)} · platform {fmtFeeUsd(d.totals.platformUsd)}
            {paidOn && " · paid to creators "}{paidOn && <b className={clsx(hist?.state === "synced" ? "text-fg" : "text-warn")}>{hist?.state === "synced" ? fmtFeeUsd(d.totals.paidCreatorUsd) : hist?.state === "syncing" ? `Syncing (${Math.floor(hist.progress * 100)}% of history)` : "Unread"}</b>}
            {d.totals.unreadRows > 0 && <span className="text-warn"> · {d.totals.unreadRows} unread, not counted</span>}
          </span>
        ) : q.error ? (
          <span className="text-xs text-warn">Unread: {q.error}</span>
        ) : null}
      </div>
      {offline ? null : !d ? (
        q.error ? <p className="text-sm text-warn">Unread. This chain did not answer. It is not zero.</p> : <Skeleton className="h-16 rounded-xl" />
      ) : !d.rows.length ? (
        <p className={clsx("text-sm", d.status === "unread" || d.status === "partial" ? "text-warn" : "text-mut")}>{d.note}</p>
      ) : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="text-[11px] uppercase tracking-wide text-mut">
              <tr>
                {head("token", "Token", false)}
                {head("lp", "LP fees")}
                {head("creator", "Creator pending")}
                {paidOn && head("paid", "Creator paid")}
                {head("platform", "Platform pending")}
                {head("total", "Total pending")}
                <th className="px-2 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.token} className="border-t border-white/5 align-top">
                  <td className="px-2 py-2">
                    <Link href={r.href} className="font-semibold hover:text-acc">{r.symbol}</Link>
                    <div className="max-w-[160px] truncate text-[11px] text-mut" title={r.token}>{r.name}</div>
                    {r.unread.length > 0 && <div className="text-[11px] text-warn" title={r.unread.join(", ")}>Unread: {r.unread.join(", ")}</div>}
                  </td>
                  <td className="px-2 py-2 text-right"><LpCell r={r} /></td>
                  <td className="px-2 py-2 text-right"><PendingCell r={r} /></td>
                  {paidOn && <td className="px-2 py-2 text-right"><PaidCell r={r} /></td>}
                  <td className="px-2 py-2 text-right"><PlatformCell r={r} /></td>
                  <td className="px-2 py-2 text-right"><Usd v={r.totalUsd} /></td>
                  <td className="px-2 py-2 text-right">
                    <div className="flex justify-end gap-1.5">
                      <CollectButton lp={r.lp} onDone={q.refresh} />
                      {r.creator.vault?.distribute && chainId !== undefined && <DistributeButton vault={r.creator.vault.address} chainId={chainId} onDone={q.refresh} />}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {paidOn && hist && hist.state !== "none" && <p className={clsx("mt-2 text-[11px]", hist.state === "synced" ? "text-mut" : "text-warn")}>{hist.note}</p>}
      {d && d.facts.length > 0 && <p className="mt-1 text-[11px] text-mut">{d.facts.join(" · ")}</p>}
    </section>
  );
}

function CreatorTable({ groups, paidOn }: { groups: CreatorGroup[]; paidOn: boolean }) {
  const [sort, setSort] = useState<"pending" | "paid" | "tokens">("pending");
  const [desc, setDesc] = useState(true);
  const sorted = byKey(groups, (g) => (sort === "pending" ? g.pendingUsd : sort === "paid" ? (g.paid.state === "synced" ? g.paid.usd : null) : g.tokens.length), desc);
  const head = (k: typeof sort, label: string) => (
    <th className="px-2 py-1.5 text-right font-medium">
      <button type="button" onClick={() => (k === sort ? setDesc((v) => !v) : (setSort(k), setDesc(true)))} className={clsx("hover:text-fg", sort === k && "text-fg")}>
        {label}{sort === k ? (desc ? " ↓" : " ↑") : ""}
      </button>
    </th>
  );
  if (!groups.length) return <section className="glass p-4 text-sm text-mut">No creators yet.</section>;
  return (
    <section className="glass p-4">
      <h2 className="mb-2 font-display text-base font-bold">By creator</h2>
      <div className="-mx-2 overflow-x-auto">
        <table className="w-full min-w-[560px] text-left text-sm">
          <thead className="text-[11px] uppercase tracking-wide text-mut">
            <tr>
              <th className="px-2 py-1.5 font-medium">Creator</th>
              {head("tokens", "Tokens")}
              {head("pending", "Pending")}
              {paidOn && head("paid", "Paid to date")}
            </tr>
          </thead>
          <tbody>
            {sorted.map((g) => (
              <tr key={g.creator + g.chains.join()} className="border-t border-white/5 align-top">
                <td className="px-2 py-2">
                  <div className="font-mono text-xs" title={g.creator}>{shortAddr(g.creator)}</div>
                  <div className="text-[11px] text-mut">{g.chains.join(", ")}</div>
                </td>
                <td className="px-2 py-2 text-right text-xs">
                  {g.tokens.map((t, i) => (
                    <span key={t.chain + t.token}>{i > 0 && ", "}<Link href={t.href} className="hover:text-acc">{t.symbol}</Link></span>
                  ))}
                </td>
                <td className="px-2 py-2 text-right text-xs"><Usd v={g.pendingUsd} /></td>
                {paidOn && <td className="px-2 py-2 text-right text-xs">
                  {g.paid.state === "synced" ? <Usd v={g.paid.usd} /> : <span className={g.paid.state === "unread" ? "text-warn" : "text-mut"}>{paidText({ state: g.paid.state, progress: g.paid.progress, creatorUsd: null })}</span>}
                </td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** The owner's fees view: every launch's creator fees pending and paid, and the platform's share,
 *  per chain and per creator. Refreshes every 60 s. */
export function FeesDashboard() {
  const list = usePoll<{ chains: ChainEntry[] }>(withBase("/api/fees"), { every: 600_000 });
  const [view, setView] = useState<"token" | "creator">("token");
  const [sort, setSort] = useState<SortKey>("total");
  const [desc, setDesc] = useState(true);
  const [byChain, setByChain] = useState<Record<string, ChainFees | null>>({});
  const onData = useCallback((key: string, d: ChainFees | null) => setByChain((s) => (s[key] === d ? s : { ...s, [key]: d })), []);
  const onSort = (k: SortKey) => {
    if (k === sort) setDesc((v) => !v);
    else { setSort(k); setDesc(k !== "token"); }
  };
  const chains = list.data?.chains ?? [];
  const loaded = Object.values(byChain).filter((x): x is ChainFees => !!x);
  // Nothing loaded yet is not $0: the tiles wait for the first chain to answer.
  const sum = (f: (d: ChainFees) => number) => (loaded.length ? loaded.reduce((s, d) => s + f(d), 0) : null);
  const unread = (sum((d) => d.totals.unreadRows) ?? 0) + chains.filter((c) => (c.kind !== "other" || c.live) && !byChain[c.key]).length;
  // paid to date: a number only when every loaded chain's history is synced and priced
  const syncing = loaded.filter((d) => d.history.state === "syncing");
  const paidUnread = loaded.some((d) => d.history.state === "unread" || (d.rows.length > 0 && d.history.state === "synced" && d.totals.paidCreatorUsd === null));
  const paidTile = !loaded.length ? "…" : syncing.length ? `Syncing (${Math.floor(Math.min(...syncing.map((d) => d.history.progress)) * 100)}% of history)` : paidUnread ? "Unread" : fmtFeeUsd(sum((d) => d.totals.paidCreatorUsd ?? 0));
  const paidOn = loaded.some((d) => d.historyEnabled);
  const groups = useMemo(() => groupByCreator(loaded.flatMap((d) => d.rows)), [loaded]);

  return (
    <div className="space-y-4">
      <div className="glass p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="page-title">Fees</h1>
          <div className="flex gap-1.5">
            <button type="button" onClick={() => setView("token")} className={clsx("btn-sm", view === "token" ? "btn-primary" : "btn-ghost")}>By token</button>
            <button type="button" onClick={() => setView("creator")} className={clsx("btn-sm", view === "creator" ? "btn-primary" : "btn-ghost")}>By creator</button>
            <button type="button" onClick={() => void list.refresh()} className="btn-ghost btn-sm"><Refresh size={12} /> Refresh</button>
          </div>
        </div>
        <p className="hint mt-1">Pending: earned and not collected or paid yet.{paidOn ? " Paid: what creators have already received, read from chain logs." : ""} USD uses today&apos;s prices.</p>
        <div className={clsx("mt-3 grid grid-cols-1 gap-2", paidOn ? "sm:grid-cols-4" : "sm:grid-cols-3")}>
          <div className="tile"><div className="text-[11px] uppercase text-mut">All pending</div><div className="num text-lg font-bold">{loaded.length ? fmtFeeUsd(sum((d) => d.totals.totalUsd)) : "…"}</div></div>
          <div className="tile"><div className="text-[11px] uppercase text-mut">Creator pending</div><div className="num text-lg font-bold">{loaded.length ? fmtFeeUsd(sum((d) => d.totals.creatorUsd)) : "…"}</div></div>
          {paidOn && <div className="tile"><div className="text-[11px] uppercase text-mut">Paid to creators</div><div className={clsx("num font-bold", paidTile.startsWith("$") || paidTile === "…" ? "text-lg" : "text-sm text-warn")}>{paidTile}</div></div>}
          <div className="tile"><div className="text-[11px] uppercase text-mut">Platform pending</div><div className="num text-lg font-bold">{loaded.length ? fmtFeeUsd(sum((d) => d.totals.platformUsd)) : "…"}</div></div>
        </div>
        {unread > 0 && <p className="mt-2 text-xs text-warn">{unread} item{unread === 1 ? "" : "s"} unread or still loading. They are not counted above.</p>}
      </div>
      <BulkCollect />
      {list.error && !chains.length && <p className="text-sm text-warn">Unread: {list.error}</p>}
      {!chains.length && !list.error && <Skeleton className="h-24 rounded-xl" />}
      {view === "creator" && <CreatorTable groups={groups} paidOn={paidOn} />}
      {/* the tables stay mounted in both views: they own the polling */}
      {chains.map((c) => <ChainTable key={c.key} entry={c} sort={sort} desc={desc} onSort={onSort} onData={onData} hidden={view !== "token"} />)}
    </div>
  );
}
