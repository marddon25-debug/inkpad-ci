"use client";
// "Top creators this week" (lib/starknet/points.ts topCreators): STARKPad launches ranked by the STARKPad fees their
// trades paid this week, counted from landed receipts (round trips excluded). Read-only; shown on the creator page.
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtUsd, shortAddr } from "@/lib/format";
import { starknetTokenHref } from "@/lib/starknet/deployments";

interface Row { rank: number; creator: string; feesUsd: number; tokens: { token: string; symbol: string; feesUsd: number }[] }

export function TopCreatorsWeek({ me }: { me?: string | null }) {
  const q = usePoll<{ rows: Row[] }>(withBase("/api/starknet/points?creators=1"), { every: 120_000 });
  const rows = q.data?.rows;
  const mine = (c: string) => !!me && BigInt(c) === BigInt(me);
  return (
    <section className="glass space-y-2 p-4" data-top-creators>
      <h2 className="font-display text-base font-semibold">Top creators this week</h2>
      <p className="text-[11px] text-mut">By the STARKPad fees their tokens&apos; trades paid since Monday 00:00 UTC.</p>
      {!rows ? (
        <p className="text-sm text-mut" role="status">{q.error ? "-" : "Reading…"}</p>
      ) : !rows.length ? (
        <p className="text-sm text-mut">No ranked creators yet this week.</p>
      ) : (
        <ol className="divide-y divide-white/[0.05] text-[13px]">
          {rows.map((r) => (
            <li key={r.creator} className={`flex items-center gap-2 py-1.5 ${mine(r.creator) ? "text-[#F2C94C]" : ""}`}>
              <span className="num w-6 shrink-0 text-mut">{r.rank}</span>
              <span className="min-w-0 flex-1 truncate">
                <span className="font-mono text-[12px]">{shortAddr(r.creator)}</span>
                {mine(r.creator) && <span className="ml-1 text-[11px]">(you)</span>}
                <span className="ml-2 text-[11px] text-mut">
                  {r.tokens.slice(0, 3).map((t, i) => <span key={t.token}>{i ? ", " : ""}<Link href={starknetTokenHref(t.token)} className="hover:underline">${t.symbol}</Link></span>)}
                  {r.tokens.length > 3 ? ` +${r.tokens.length - 3}` : ""}
                </span>
              </span>
              <span className="num shrink-0 font-semibold">{fmtUsd(r.feesUsd)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
