"use client";
import { formatWei } from "@/lib/curveCustom";
import { fmtBps } from "@/lib/format";
import { inkTaxCapText } from "@/lib/inkpad/launch";
import { inkPoolFeeText } from "@/lib/inkpad/venue";
import { useInkPadFacts } from "./useInkPad";

const ethOf = (w: bigint | null) => (w === null ? "-" : `${formatWei(w)} ETH`);

/** The pad's own terms, read from Ink in the visitor's browser as the page opens. "-" = not read. */
export function InkPadFactsTable() {
  const { facts: f } = useInkPadFacts();
  const rows: [string, string][] = [
    ["Launch fee", f.creationFee === null ? "-" : f.creationFee === 0n ? "None" : ethOf(f.creationFee)],
    ["Platform fee on a trade", fmtBps(f.tokenFeeBps)],
    ["Pool fee", f.v4Venue === true ? inkPoolFeeText(f.poolFeePpm) : "-"],
    ["Creator tax, up to", inkTaxCapText(f.taxCapBps, fmtBps)],
    ["Platform share of each new token's supply", fmtBps(f.platformSupplyBps)],
    ["Platform share of creator tax", f.creatorTaxPlatformBps === null ? "-" : `${fmtBps(f.creatorTaxPlatformBps)} now. The platform can change it, and who is paid`],
  ];
  return (
    <dl className="divide-y divide-white/[0.06]" data-ink-facts>
      {rows.map(([k, v]) => (
        <div key={k} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5 text-[13.5px]">
          <dt className="text-mut">{k}</dt>
          <dd className="num font-semibold text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
