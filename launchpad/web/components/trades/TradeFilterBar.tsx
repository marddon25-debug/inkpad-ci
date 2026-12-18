"use client";
// The tape's filters, the same on every chain (lib/bigTrades.ts): side, a minimum $ size, and a wallet.
// "$500+" is the big-trade cut the chart and the tape highlight; a $ filter never lets an unknown-USD trade through.
import clsx from "clsx";
import { BIG_TRADE_USD, type SideFilter, type TradeFilter } from "@/lib/bigTrades";

const SIZES: [number, string][] = [[0, "Any size"], [BIG_TRADE_USD, "$500+"], [1_000, "$1K+"], [5_000, "$5K+"]];

export function TradeFilterBar({ value, onChange, count, mineLabel }: {
  value: TradeFilter;
  onChange: (f: TradeFilter) => void;
  /** rows that pass, shown at the end */
  count?: number;
  /** optional "Mine" shortcut: fills the wallet filter with the connected address */
  mineLabel?: { address: string } | null;
}) {
  const chip = (on: boolean) => clsx("rounded-md px-2.5 py-0.5", on ? "bg-white/10 text-fg" : "text-mut hover:text-fg");
  const set = (p: Partial<TradeFilter>) => onChange({ ...value, ...p });
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <div className="flex rounded-lg border border-white/[0.08] p-0.5" role="group" aria-label="Side">
        {([["all", "All"], ["buy", "Buys"], ["sell", "Sells"]] as [SideFilter, string][]).map(([k, l]) => (
          <button key={k} type="button" aria-pressed={value.side === k} onClick={() => set({ side: k })} className={chip(value.side === k)}>{l}</button>
        ))}
      </div>
      <div className="flex rounded-lg border border-white/[0.08] p-0.5" role="group" aria-label="Minimum size">
        {SIZES.map(([v, l]) => (
          <button key={v} type="button" aria-pressed={value.minUsd === v} onClick={() => set({ minUsd: v })} className={chip(value.minUsd === v)}>{l}</button>
        ))}
      </div>
      <input value={value.wallet} onChange={(e) => set({ wallet: e.target.value })} placeholder="Wallet 0x…" aria-label="Filter by wallet"
        className="w-28 rounded-lg border border-white/[0.08] bg-black/20 px-2 py-1 font-mono text-[11px] text-fg outline-none placeholder:text-mut focus:border-acc/50 sm:w-36" />
      {mineLabel && (
        <button type="button" onClick={() => set({ wallet: value.wallet.toLowerCase() === mineLabel.address.toLowerCase() ? "" : mineLabel.address })} className={chip(value.wallet.toLowerCase() === mineLabel.address.toLowerCase())}>Mine</button>
      )}
      {typeof count === "number" && <span className="ml-auto text-mut">{count.toLocaleString("en-US")} trade{count === 1 ? "" : "s"}</span>}
    </div>
  );
}
