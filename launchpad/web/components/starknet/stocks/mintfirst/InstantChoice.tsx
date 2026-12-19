"use client";
// STARKStock instant buy ("mint-first", docs/STOCK_MINT_FIRST_DESIGN.md): the trade box's choice between Instant (firm
// price = live + 3%, arrives in seconds) and Standard (market price, about a minute). Presentational only: the trade
// box passes both quotes in. Not rendered anywhere until the patch plan is applied and
// NEXT_PUBLIC_STARKNET_STOCKS_MINT_FIRST=1 (pageFlagOn). Shows both prices side by side, as the owner asked.
import clsx from "clsx";
import { INSTANT_LABEL, INSTANT_NOTE, pageFlagOn } from "@/lib/starknet/stockMintFirst";

export const instantShown = () => pageFlagOn(process.env.NEXT_PUBLIC_STARKNET_STOCKS_MINT_FIRST);

export interface Choice { label: string; price: string; shares: string; time: string; note?: string }
const fmtUsd6 = (x: bigint) => `$${(Number(x) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtShares = (raw: bigint, decimals: number) => (Number(raw) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 6 });

export function instantChoice(q: { firmPx6: bigint; shares: bigint; decimals: number }): Choice {
  return { label: INSTANT_LABEL, price: fmtUsd6(q.firmPx6), shares: fmtShares(q.shares, q.decimals), time: "seconds", note: "Firm price" };
}
export function standardChoice(q: { px6: bigint; minShares: bigint; decimals: number }): Choice {
  return { label: "Standard", price: fmtUsd6(q.px6), shares: `${fmtShares(q.minShares, q.decimals)} or more`, time: "~1 min", note: "Market price" };
}

export default function InstantChoice(p: { instant: Choice | null; standard: Choice; picked: "instant" | "standard"; onPick(v: "instant" | "standard"): void; reason?: string }) {
  const rows: ["instant" | "standard", Choice | null][] = [["instant", p.instant], ["standard", p.standard]];
  return (
    <div className="space-y-2" data-testid="sn-stocks-instant-choice">
      <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Speed">
        {rows.map(([k, c]) => (
          <button key={k} type="button" role="radio" aria-checked={p.picked === k} disabled={!c} onClick={() => c && p.onPick(k)}
            className={clsx("rounded-xl border px-3 py-2 text-left text-[12px]", p.picked === k ? "border-white/30 bg-white/10" : "border-white/[0.06] bg-black/25", !c && "opacity-50")}>
            <span className="block font-semibold text-white">{c?.label ?? INSTANT_LABEL}</span>
            {c ? (
              <>
                <span className="block text-white">{c.price} per share</span>
                <span className="block text-mut">{c.shares} shares, {c.time}</span>
                {c.note && <span className="block text-mut">{c.note}</span>}
              </>
            ) : <span className="block text-mut">{p.reason ?? "Not available right now"}</span>}
          </button>
        ))}
      </div>
      <p className="text-[11px] text-mut">{INSTANT_NOTE}</p>
    </div>
  );
}
