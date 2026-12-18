import { historyLabel, type TradeHistory } from "@/lib/tradeHistory";

/** "Syncing (x%)" / "Recent trades" beside a trade list or chart; nothing when the history is whole. */
export function SyncChip({ history, syncing, className = "" }: { history?: TradeHistory | null; syncing?: boolean; className?: string }) {
  const l = historyLabel(history, syncing);
  if (!l) return null;
  const busy = l.text.startsWith("Syncing");
  return (
    <span className={`chip chip-mut text-[10px] ${busy ? "animate-pulse" : ""} ${className}`} title={l.title} aria-live="polite">
      {l.text}
    </span>
  );
}
