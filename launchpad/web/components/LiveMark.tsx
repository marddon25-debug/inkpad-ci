"use client";
import clsx from "clsx";

/** Next to a live balance: a faint dot that pulses while it is re-read, or "stale" (with the
 *  reason on hover) when the last read failed and the number shown is the last good one. */
export function LiveMark({ refreshing, stale, error, className }: { refreshing: boolean; stale: boolean; error?: string; className?: string }) {
  if (stale)
    return (
      <span data-balance-state="stale" className={clsx("ml-1 text-warn", className)} title={`Couldn't refresh${error ? ` (${error})` : ""} - this is the last balance read. Retrying…`}>
        · not updated
      </span>
    );
  return (
    <span
      data-balance-state={refreshing ? "updating" : "live"}
      aria-label={refreshing ? "Updating balance" : undefined}
      title={refreshing ? "Updating…" : "Live"}
      className={clsx("ml-1 inline-block h-1.5 w-1.5 rounded-full align-middle transition-opacity", refreshing ? "animate-pulse bg-acc opacity-100" : "bg-acc opacity-30", className)}
    />
  );
}
