"use client";
// OTHER HOLDERS' P&L (owner 2026-12-12: "we can consider others pnls .. like other holders aside from allocation and
// other stuff"), above the Holder book: the organic holders only (lib/starknet/holderPnl.ts organicSummary): no
// launch-allocation-only wallets, desk wallets, platform / owner wallets or pools / contracts, each group can be
// included; exited investors on or off. Unknown values are never counted as zero ("(N unknown)"). No new read: the
// Holder book's rows. A "value if every organic holder exited at once" figure is NOT shown: the pool's depth isn't read here, and a figure
// without it would be a guess.
import { useMemo, useState, type ReactNode } from "react";
import { fmtCompact, fmtPct, fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { canonical } from "@/lib/devWallets";
import { holdText, organicSummary, PNL_BUCKETS, type HolderRow } from "@/lib/starknet/holderPnl";

const signed = (v: number | null, fmt: (n: number) => string) => (v === null || !Number.isFinite(v) ? "-" : `${v > 0 ? "+" : v < 0 ? "-" : ""}${fmt(Math.abs(v))}`);
const tone = (v: number | null) => (v === null ? "text-mut" : v > 0 ? "text-up" : v < 0 ? "text-down" : "");
const unk = (n: number) => (n ? <span className="text-mut"> ({n} unknown)</span> : null);
const BUCKET_TONE = ["bg-up", "bg-up/70", "bg-up/35", "bg-down/45", "bg-down"];

export function DeskOrganicPnl({ rows, mine, priceUsd, supply, onWallet, hideOurs = false }: { rows: readonly HolderRow[]; mine: ReadonlySet<string>; priceUsd: number; supply: number; onWallet: (a: string) => void; hideOurs?: boolean }) {
  const [inc0, setInc] = useState({ allocations: false, desk: false, platform: false, contracts: false, exited: true });
  // "Hide our wallets" (the Holder book's chip) keeps our desk and platform wallets out here too
  const inc = useMemo(() => (hideOurs ? { ...inc0, desk: false, platform: false } : inc0), [inc0, hideOurs]);
  const now = Math.floor(Date.now() / 1000);
  // (the minute, not the clock: the figures follow the price and the rows)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const s = useMemo(() => organicSummary(rows, { key: canonical, mine, include: inc, priceUsd, nowSec: now, supply }), [rows, mine, inc, priceUsd, supply]);
  const chip = (k: keyof typeof inc, label: string) => (
    <button type="button" aria-pressed={inc[k]} onClick={() => setInc((x) => ({ ...x, [k]: !x[k] }))}
      className={`inline-flex min-h-11 items-center rounded-full border px-2.5 text-[11px] font-semibold transition sm:min-h-7 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${inc[k] ? "border-acc/50 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{label}</button>
  );
  const vsNow = s.avgEntryUsd !== null && priceUsd > 0 ? (priceUsd / s.avgEntryUsd - 1) * 100 : null;
  const beVs = s.breakEvenUsd !== null && s.breakEvenUsd > 0 && priceUsd > 0 ? (priceUsd / s.breakEvenUsd - 1) * 100 : null;
  const bucketed = s.buckets.reduce((a, b) => a + b, 0);
  const stat = (label: string, v: ReactNode, title?: string) => (
    <div className="min-w-0" title={title}><dt className="text-[10px] uppercase tracking-wide text-mut">{label}</dt><dd className="num truncate text-[12px]">{v}</dd></div>
  );
  const who = (w: OrganicWho) => (w ? <button type="button" onClick={() => onWallet(w.address)} className="font-mono text-acc hover:underline" title="Filter the trade history to this wallet">{shortAddr(w.address)}</button> : "-");
  return (
    <section className="space-y-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3" aria-labelledby="desk-organic-title" data-desk-organic>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="desk-organic-title" className="font-display text-[13px] font-bold">Other holders P&amp;L</h3>
        <span className="text-[11px] text-mut">{s.wallets.toLocaleString("en-US")} organic wallet{s.wallets === 1 ? "" : "s"}: without launch allocations, our desk, platform wallets and pools unless included</span>
        <div className="flex flex-wrap gap-1.5 sm:ml-auto" role="group" aria-label="Include in other holders">
          {chip("exited", "Exited investors")}
          {chip("allocations", "+ Allocation wallets")}
          {!hideOurs && chip("desk", "+ Our desk")}
          {!hideOurs && chip("platform", "+ Platform")}
          {chip("contracts", "+ Pools / contracts")}
        </div>
      </div>
      {!s.wallets ? (
        <p className="py-2 text-center text-[12px] text-mut">No organic holders yet: only allocations, our desk and platform wallets hold this token. Include a group above to see theirs.</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 xl:grid-cols-6">
            {stat("Invested", <>{fmtUsdCompact(s.investedUsd)}{unk(s.investedUnknown)}</>)}
            {stat("Realized", <><span className={tone(s.realizedUsd)}>{signed(s.realizedUsd, fmtUsdCompact)}</span>{unk(s.realizedUnknown)}</>)}
            {stat("Unrealized", <><span className={tone(s.unrealizedUsd)}>{signed(s.unrealizedUsd, fmtUsdCompact)}</span>{unk(s.unrealizedUnknown)}</>, "The bought tokens still held, at the price now, minus their cost")}
            {stat("Total P&L", <><span className={tone(s.totalUsd)}>{signed(s.totalUsd, fmtUsdCompact)}</span> <span className={tone(s.totalPct)}>{s.totalPct === null ? "" : `(${fmtPct(s.totalPct, { sign: true })})`}</span>{unk(s.totalUnknown)}</>, "Realized + unrealized, and over what those wallets invested")}
            {stat("In profit", <>{s.inProfit} / {s.inProfit + s.atLoss + s.flat} <span className="text-mut">{s.pctInProfit === null ? "" : `(${fmtPct(s.pctInProfit)})`}</span>{s.atLoss ? <span className="text-down"> · {s.atLoss} at a loss</span> : null}</>)}
            {stat("Median hold", s.medianHoldSec === null ? "-" : holdText(s.medianHoldSec), "Of the wallets holding now")}
            {stat("Avg entry", <>{s.avgEntryUsd === null ? "-" : fmtUsd(s.avgEntryUsd)} <span className={tone(vsNow)}>{vsNow === null ? "" : `(now ${fmtPct(vsNow, { sign: true })})`}</span></>, "Cost-weighted: every buy's USD over every token bought; the price now against it")}
            {stat("Entry mcap", s.avgEntryMcapUsd === null ? "-" : fmtUsdCompact(s.avgEntryMcapUsd))}
            {stat("Break-even", s.breakEvenUsd === null ? "-" : s.breakEvenUsd === 0 ? "in profit at any price" : <>{fmtUsd(s.breakEvenUsd)} <span className={tone(beVs)}>{beVs === null ? "" : `(now ${fmtPct(beVs, { sign: true })})`}</span></>, "The price at which the group's total P&L is zero: what its held bought tokens cost, minus what its sells already realized, over those tokens")}
            {stat("Price now", priceUsd > 0 ? fmtUsd(priceUsd) : "-")}
            {stat("Biggest winner", <>{who(s.best)} <span className={tone(s.best?.totalUsd ?? null)}>{s.best ? signed(s.best.totalUsd, fmtUsdCompact) : ""}</span></>)}
            {stat("Biggest loser", <>{who(s.worst)} <span className={tone(s.worst?.totalUsd ?? null)}>{s.worst ? signed(s.worst.totalUsd, fmtUsdCompact) : ""}</span></>)}
          </dl>
          <div className="space-y-1" data-desk-organic-buckets>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-white/[0.05]" role="img" aria-label={`P&L distribution: ${PNL_BUCKETS.map((b, i) => `${b} ${s.buckets[i]}`).join(", ")}`}>
              {bucketed > 0 && s.buckets.map((n, i) => (n ? <span key={i} className={BUCKET_TONE[i]} style={{ width: `${(n / bucketed) * 100}%` }} /> : null))}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-mut">
              {PNL_BUCKETS.map((b, i) => <span key={b} className="inline-flex items-center gap-1"><span className={`inline-block h-2 w-2 rounded-sm ${BUCKET_TONE[i]}`} />{b} <b className="num text-fg">{fmtCompact(s.buckets[i])}</b></span>)}
              {s.bucketUnknown ? <span>({s.bucketUnknown} unknown)</span> : null}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
type OrganicWho = { address: string; totalUsd: number; totalPct: number | null } | null;
