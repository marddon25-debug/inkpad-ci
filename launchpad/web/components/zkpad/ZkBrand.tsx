import clsx from "clsx";
import { ZKPAD } from "@/lib/zkpad/site";

/** ZKPad's mark: a Z drawn in one stroke on a deep tile, its last corner a dot. Its own drawing (not ZKsync's arrows,
 *  not STARKPad's mark); the same shape as public/zkpad-icon.svg. */
export function ZkMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className={clsx("shrink-0", className)}>
      <rect width="64" height="64" rx="16" fill="#0d1040" />
      <path d="M19 20H45L19 44H37" fill="none" stroke={ZKPAD.accent} strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="46.5" cy="44" r="4.5" fill={ZKPAD.accent2} />
    </svg>
  );
}

/** "ZKPad" with where it comes from: the name in the UI type ("Pad" in the accent), "by STARKPad" beside it. */
export function ZkName({ className, lineage = true }: { className?: string; lineage?: boolean }) {
  return (
    <span className={clsx("flex min-w-0 items-baseline gap-2", className)}>
      <span className="font-display text-[17px] font-bold leading-none tracking-tight text-fg">ZK<span className="text-acc">Pad</span></span>
      {lineage && <span className="hidden whitespace-nowrap text-[11px] font-medium leading-none text-mut sm:inline" data-zk-lineage>{ZKPAD.lineage}</span>}
    </span>
  );
}
