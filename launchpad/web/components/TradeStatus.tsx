"use client";
// The viewer's OWN in-flight trade, shown inside the trade panel the instant they submit — a
// clear pending → confirmed / failed acknowledgement that does not wait on the tape's next poll.
// Presentational only: the panel owns the state and clears it. Money safety is unaffected; this
// never asserts a fill the chain did not report (the panel sets `confirmed` only on a successful
// receipt, `failed` on a revert or rejection).
import clsx from "clsx";
import { Check, Close } from "./icons";

export type TradeStage = "pending" | "confirmed" | "failed";
export interface OptimisticTrade {
  stage: TradeStage;
  side: "buy" | "sell";
  symbol: string;
  /** The amount the user entered (its own units), shown while known. */
  amount?: string;
  /** A short reason on failure. */
  note?: string;
}

export function TradeStatus({ trade, onDismiss }: { trade: OptimisticTrade | null; onDismiss?: () => void }) {
  if (!trade) return null;
  const { stage, side, symbol, amount, note } = trade;
  const verb = side === "buy" ? "Buy" : "Sell";
  const tone =
    stage === "confirmed" ? "border-up/30 bg-up/[0.08] text-up"
      : stage === "failed" ? "border-danger/30 bg-danger/[0.07] text-danger"
        : "border-white/10 bg-white/[0.05] text-white/85";
  const label =
    stage === "confirmed" ? `${verb === "Buy" ? "Bought" : "Sold"} $${symbol} · confirmed`
      : stage === "failed" ? `${verb} $${symbol} · ${note || "not completed"}`
        : `${verb} $${symbol}${amount ? ` · ${amount}` : ""} · pending`;
  return (
    <div
      role="status"
      aria-live="polite"
      className={clsx("mt-2.5 flex items-center gap-2 rounded-xl border px-2.5 py-2 text-[12px] font-medium", tone)}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        {stage === "pending" ? (
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
        ) : stage === "confirmed" ? (
          <Check size={14} aria-hidden />
        ) : (
          <Close size={14} aria-hidden />
        )}
      </span>
      <span className={clsx("min-w-0 flex-1", stage === "failed" ? "break-words" : "truncate")}>{label}</span>
      {stage !== "pending" && onDismiss && (
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 rounded p-0.5 opacity-60 hover:opacity-100">
          <Close size={12} aria-hidden />
        </button>
      )}
    </div>
  );
}
