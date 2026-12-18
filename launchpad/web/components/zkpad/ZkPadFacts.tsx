"use client";
import { formatWei } from "@/lib/curveCustom";
import { lpLineFor } from "@/lib/lpPolicy";
import { fmtBps } from "@/lib/format";
import { useZkPadFacts } from "./useZkPad";

const ethOf = (w: bigint | null) => (w === null ? "-" : `${formatWei(w)} ETH`);

/** The pad's own terms, read from ZKsync Era in the visitor's browser as the page opens. "-" = not read. */
export function ZkPadFactsTable() {
  const { facts: f } = useZkPadFacts();
  const rows: [string, string][] = [
    ["Launch fee", f.creationFee === null ? "-" : f.creationFee === 0n ? "None" : ethOf(f.creationFee)],
    ["Trade fee on the curve", fmtBps(f.tradeFeeBps)],
    ["Platform fee in the token, after graduation", fmtBps(f.tokenFeeBps)],
    ["Standard curve graduates after", ethOf(f.gradTarget)],
    ["Lowest starting liquidity", ethOf(f.minVirtualBase)],
    ["Creator tax, at most", fmtBps(f.taxCapBps)],
    ["Anti-snipe tax, at most", f.launchTaxCapBps === null || f.launchTaxMaxSec === null ? "-" : `${fmtBps(f.launchTaxCapBps)} for up to ${Math.floor(f.launchTaxMaxSec / 86400)} days`],
    ["Shortest liquidity lock", f.minLockSec === null ? "-" : `${Math.floor(f.minLockSec / 86400)} days`],
    ["Liquidity after graduation", f.lpAfter ? lpLineFor(f.lpAfter) : "-"],
  ];
  return (
    <dl className="divide-y divide-white/[0.06]" data-zk-facts>
      {rows.map(([k, v]) => (
        <div key={k} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5 text-[13.5px]">
          <dt className="text-mut">{k}</dt>
          <dd className="num font-semibold text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
