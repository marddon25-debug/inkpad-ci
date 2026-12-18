"use client";
import { formatWei } from "@/lib/curveCustom";
import { lpLineFor } from "@/lib/lpPolicy";
import { fmtBps } from "@/lib/format";
import { inkPoolFeeText, inkLpAfterLine } from "@/lib/inkpad/venue";
import { useInkPadFacts } from "./useInkPad";

const ethOf = (w: bigint | null) => (w === null ? "-" : `${formatWei(w)} ETH`);

/** The pad's own terms, read from Ink in the visitor's browser as the page opens. "-" = not read. */
export function InkPadFactsTable() {
  const { facts: f } = useInkPadFacts();
  const rows: [string, string][] = [
    ["Launch fee", f.creationFee === null ? "-" : f.creationFee === 0n ? "None" : ethOf(f.creationFee)],
    ["Trade fee on the curve", fmtBps(f.tradeFeeBps)],
    ["Platform fee after graduation", fmtBps(f.tokenFeeBps)],
    ["Pool fee after graduation", f.v4Venue === true ? inkPoolFeeText(f.poolFeePpm) : "-"],
    ["Standard curve graduates after", ethOf(f.gradTarget)],
    ["Lowest starting liquidity", ethOf(f.minVirtualBase)],
    ["Creator tax, at most", fmtBps(f.taxCapBps)],
    ["Anti-snipe tax on a curve, at most", f.launchTaxCapBps === null || f.launchTaxMaxSec === null ? "-" : `${fmtBps(f.launchTaxCapBps)} for up to ${Math.floor(f.launchTaxMaxSec / 60)} minutes`],
    ["Platform share of each new token's supply", fmtBps(f.platformSupplyBps)],
    ["Liquidity lock", f.minLockSec === null ? "-" : `${Math.floor(f.minLockSec / 86400)} days`],
    ["Platform share of creator tax", f.creatorTaxPlatformBps === null ? "-" : `${fmtBps(f.creatorTaxPlatformBps)} now, at most 50%`],
    ["Liquidity", inkLpAfterLine(f.v4Venue, f.lpAfter ? lpLineFor(f.lpAfter) : null) ?? "-"],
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
