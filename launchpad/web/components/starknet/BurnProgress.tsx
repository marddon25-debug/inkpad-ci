"use client";
import { fmtUnits } from "@/lib/client/starknetTx";
import { burnPct, fmtBurnPct } from "@/lib/starknet/feePayout";

/**
 * Burn progress on a STARKPad token's page: everything sent to 0xdead (buybacks, the token side of the fees, the tax's
 * burned share) against the supply, read from the chain (rewards.ts `burn`), and the buybacks' own part on a launch
 * that buys back. Nothing while nothing is burned on a launch without buybacks.
 */
export function BurnProgress({ burned, supply, decimals, symbol, byBuyback }: { burned: string; supply: string; decimals: number; symbol: string; byBuyback?: string }) {
  const b = BigInt(burned || "0"), s = BigInt(supply || "0");
  const bb = byBuyback != null ? BigInt(byBuyback) : null;
  if (s <= 0n || (b === 0n && bb == null)) return null;
  const pct = burnPct(b, s);
  const w = pct == null ? 0 : Math.min(100, pct);
  return (
    <div className="space-y-1.5 rounded-xl border border-white/10 p-3" data-burn-progress>
      <div className="flex items-baseline justify-between">
        <p className="font-semibold text-fg">Burned</p>
        <span className="num text-fg">{fmtBurnPct(pct)} of supply</span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-white/10" role="progressbar" aria-label="Share of the supply burned" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(w.toFixed(2))}>
        <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${b > 0n ? Math.max(w, 0.5) : 0}%`, background: "linear-gradient(90deg,#EC796B,#F4A48B)" }} />
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
        <dt className="text-mut">Total burned</dt><dd className="num text-right">{fmtUnits(b, decimals, 0)} {symbol}</dd>
        {bb != null && (<><dt className="text-mut">By buybacks</dt><dd className="num text-right">{fmtUnits(bb, decimals, 0)} {symbol}</dd></>)}
      </dl>
    </div>
  );
}
