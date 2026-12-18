// The token page's compact "Pools" list (owner 2026-12-10): every Ekubo pool of the token STARKPad reads, deepest first:
// pair, fee, liquidity, 24 h volume. The pool that sets the price is marked; a pool with only dust liquidity is dimmed
// (it never sets the price or draws a candle: lib/starknet/poolSet.ts). Pairs and numbers only: no pool is labelled with
// another launchpad's name. Unknown figures read "-". Wiring: scripts/sn-pool-set.test.mjs.
import type { PoolRow } from "@/lib/starknet/poolSet";
import { fmtUsdCompact } from "@/lib/format";

const SHOW = 6;

export const poolFeeLabel = (pct: number) => (Number.isFinite(pct) && pct > 0 ? `${Number(pct.toFixed(pct >= 1 ? 2 : 4))}%` : "-");

export function PoolsList({ pools, symbol }: { pools: readonly PoolRow[]; symbol: string }) {
  if (!pools.length) return null;
  const rows = pools.slice(0, SHOW);
  const more = pools.length - rows.length;
  return (
    <div className="glass p-4 text-xs" data-pools-list>
      <div className="label mb-2">Pools</div>
      <table className="w-full whitespace-nowrap leading-5">
        <thead>
          <tr className="text-[10px] text-mut">
            <th className="text-left font-normal">Pair</th>
            <th className="text-right font-normal">Fee</th>
            <th className="text-right font-normal">Liquidity</th>
            <th className="text-right font-normal">24h vol</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id} data-pool={p.id} data-pool-real={p.real || undefined} className={p.real ? "" : "text-mut"} title={p.price ? "Sets the price" : p.real ? undefined : "Dust liquidity: never sets the price or the chart"}>
              <td className="text-left">
                {symbol || "-"}/{p.quoteSymbol || "-"}
                {p.price && <span className="ml-1 rounded border border-line px-1 text-[9px] text-mut">price</span>}
              </td>
              <td className="num text-right">{poolFeeLabel(p.feePct)}</td>
              <td className="num text-right">{fmtUsdCompact(p.liquidityUsd)}</td>
              <td className="num text-right">{fmtUsdCompact(p.vol24Usd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {more > 0 && <p className="mt-1 text-[10px] text-mut">+{more} more</p>}
    </div>
  );
}
