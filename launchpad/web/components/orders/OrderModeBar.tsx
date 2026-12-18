"use client";
// The order-type switch at the top of the trade ticket: Market (the existing live swap), Limit (an
// on-chain KyberSwap limit order), and Advanced (server-watched stop / TP-SL / trailing / DCA with
// one-tap execution). Shared by ArcVenueTrade and TradePanel so both panels gain the same controls.
import clsx from "clsx";

export type OrderMode = "market" | "limit" | "advanced" | "twap";
const TABS: { key: OrderMode; label: string }[] = [
  { key: "market", label: "Market" },
  { key: "limit", label: "Limit" },
  { key: "advanced", label: "Advanced" },
  { key: "twap", label: "TWAP" },
];

export function OrderModeBar({ mode, onChange, attention = 0 }: { mode: OrderMode; onChange: (m: OrderMode) => void; attention?: number }) {
  return (
    <div className="flex rounded-xl border border-white/[0.06] bg-black/25 p-1 text-[13px]" role="group" aria-label="Order type">
      {TABS.map((t) => (
        <button
          key={t.key}
          type="button"
          aria-pressed={mode === t.key}
          onClick={() => onChange(t.key)}
          className={clsx("relative min-h-[34px] flex-1 rounded-lg py-1.5 font-semibold transition", mode === t.key ? "bg-white/[0.08] text-white" : "text-mut hover:text-white")}
        >
          {t.label}
          {t.key === "advanced" && attention > 0 && (
            <span className="absolute right-1.5 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-acc px-1 text-[10px] font-bold text-ink" aria-label={`${attention} need action`}>{attention}</span>
          )}
        </button>
      ))}
    </div>
  );
}
