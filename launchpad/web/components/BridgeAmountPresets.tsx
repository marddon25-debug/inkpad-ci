"use client";
// Balance line + quick-amount buttons (20% · 50% · Max) for a bridge amount input. Pure UI: the
// engine passes the connected wallet's live balance and a setter; a percentage sets the amount to
// that share of the SPENDABLE balance (balance minus an optional gas reserve, e.g. Arc USDC).
import { formatUnits } from "viem";

const PCTS = [20, 50] as const;

export function BridgeAmountPresets({ balance, decimals, symbol, reserve = 0n, disabled, onAmount }: {
  balance: bigint | null;
  decimals: number;
  symbol: string;
  reserve?: bigint;
  disabled?: boolean;
  onAmount: (value: string) => void;
}) {
  if (balance === null) return null;
  const spendable = balance > reserve ? balance - reserve : 0n;
  const fmt = (v: bigint) => Number(formatUnits(v, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });
  const set = (pct: number) => onAmount(formatUnits(pct >= 100 ? spendable : (spendable * BigInt(pct)) / 100n, decimals));
  const off = !!disabled || spendable <= 0n;
  const btn = "rounded-md border px-1.5 py-0.5 font-semibold transition disabled:opacity-40";
  return (
    <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
      <span className="min-w-0 truncate text-mut">Balance <span className="font-mono text-fg">{fmt(balance)} {symbol}</span></span>
      <div className="flex shrink-0 gap-1">
        {PCTS.map((p) => (
          <button key={p} type="button" disabled={off} onClick={() => set(p)}
            className={`${btn} border-white/[0.08] bg-white/[0.03] text-mut hover:border-acc/40 hover:text-acc`}>{p}%</button>
        ))}
        <button type="button" disabled={off} onClick={() => set(100)}
          className={`${btn} border-acc/30 bg-acc/[0.08] text-acc hover:bg-acc/[0.14]`}>Max</button>
      </div>
    </div>
  );
}
