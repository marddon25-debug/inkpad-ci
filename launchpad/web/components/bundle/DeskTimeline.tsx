"use client";
// One wallet's history of this token, under its Holder book row (owner 2026-12-12: "can show history of those who sold
// and bought again"): every buy and sell with the time, size, price and the running balance; exits (95% or more of the
// cycle sold) and re-entries marked; realized P&L per cycle (lib/starknet/holderPnl.ts walletTimeline). From the same
// stored tape as the Holder book (/api/starknet/holder-book?wallet=), no chain read. Unknown figures "-".
import { useMemo } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtCompact, fmtUsd, fmtUsdCompact } from "@/lib/format";
import { walletTimeline } from "@/lib/starknet/holderPnl";
import type { HolderTimeline } from "@/lib/server/starknet/holderBook";
import { InlineError, RowsSkeleton } from "@/components/bundle/DeskSection";

const signed = (v: number | null) => (v === null ? "-" : `${v > 0 ? "+" : v < 0 ? "-" : ""}${fmtUsdCompact(Math.abs(v))}`);
const tone = (v: number | null) => (v === null ? "text-mut" : v > 0 ? "text-up" : v < 0 ? "text-down" : "");
const when = (t: number) => new Date(t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function DeskTimeline({ token, wallet }: { token: string; wallet: string }) {
  const q = usePoll<HolderTimeline>(withBase(`/api/starknet/holder-book?token=${token}&wallet=${wallet}`), { every: 60_000 });
  const t = useMemo(() => (q.data && Array.isArray(q.data.trades) ? walletTimeline(q.data.trades, q.data.start || 0) : null), [q.data]);
  if (!t) return q.error ? <InlineError text="This wallet's history didn't load." onRetry={() => void q.refresh()} /> : <RowsSkeleton rows={3} />;
  if (!t.rows.length) return <p className="py-2 text-mut">No stored trades for this wallet{q.data?.start ? ": it holds a launch allocation only" : ""}.</p>;
  return (
    <div className="space-y-2 whitespace-normal py-1 text-[11px]" data-desk-timeline>
      <p className="text-mut">
        {t.cycles.length} cycle{t.cycles.length === 1 ? "" : "s"}{t.reentries ? ` · re-entered ${t.reentries} time${t.reentries === 1 ? "" : "s"}` : ""} · an exit is a sell that leaves 5% or less of the cycle&apos;s peak{q.data && !q.data.full ? " · from the stored trades only (not the whole history)" : ""}
      </p>
      <div className="flex flex-wrap gap-1.5" data-desk-timeline-cycles>
        {t.cycles.map((c) => (
          <span key={c.n} className="rounded-md border border-white/[0.08] px-2 py-1">
            Cycle {c.n}: {when(c.from)} to {c.to === null ? "now" : when(c.to)} · bought {fmtCompact(c.boughtTokens)} for {fmtUsdCompact(c.investedUsd)} · sold {fmtCompact(c.soldTokens)} for {fmtUsdCompact(c.soldUsd)} · realized <b className={tone(c.realizedUsd)}>{signed(c.realizedUsd)}</b>
          </span>
        ))}
      </div>
      <div className="max-h-64 overflow-auto rounded-md border border-white/[0.05]">
        <table className="w-full whitespace-nowrap">
          <thead className="sticky top-0 bg-[#070727] text-[10px] uppercase text-mut"><tr><th className="px-2 py-1 text-left">Time</th><th className="px-2 text-left">Side</th><th className="px-2 text-right">Tokens</th><th className="px-2 text-right">USD</th><th className="px-2 text-right">Price</th><th className="px-2 text-right">Balance after</th><th className="px-2 text-left" /></tr></thead>
          <tbody className="num">
            {t.rows.map((r, i) => (
              <tr key={`${r.txHash ?? ""}:${i}`} className="border-t border-white/[0.04]">
                <td className="px-2 py-0.5">{when(r.time)}</td>
                <td className={`px-2 ${r.side === "buy" ? "text-up" : "text-down"}`}>{r.side === "buy" ? "Buy" : "Sell"}</td>
                <td className="px-2 text-right">{fmtCompact(r.tokenAmount)}</td>
                <td className="px-2 text-right">{fmtUsdCompact(r.valueUsd)}</td>
                <td className="px-2 text-right">{r.priceUsd === null ? "-" : fmtUsd(r.priceUsd)}</td>
                <td className="px-2 text-right">{fmtCompact(r.balance)}</td>
                <td className="px-2">{r.mark === "exit" ? <span className="rounded bg-down/15 px-1 font-semibold text-down">Exit</span> : r.mark === "reentry" ? <span className="rounded bg-[#EC796B]/15 px-1 font-semibold text-[#EC796B]">Re-entry</span> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
