import clsx from "clsx";
import { INKPAD } from "@/lib/inkpad/site";

/** The mark (owner picked option A, 2026-12-18): Ink's purple disc with three white rounded columns rising from its
 *  lower edge, in the rounded-streak language of Ink's own mark but its own drawing. Same shape as
 *  public/inkpad-icon.svg and brand/inklauncher-mark.svg. */
export function InkMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className={clsx("shrink-0", className)}>
      <circle cx="32" cy="32" r="32" fill={INKPAD.accent} />
      <path d="M14.5 58.79V36A5 5 0 0 1 24.5 36V63.11A32 32 0 0 1 14.5 58.79ZM27 63.61V17A5 5 0 0 1 37 17V63.61A32 32 0 0 1 27 63.61ZM39.5 63.11V27.5A5 5 0 0 1 49.5 27.5V58.79A32 32 0 0 1 39.5 63.11Z" fill="#fff" />
    </svg>
  );
}

/** "INK Launcher": the name in the UI type, "Pad" in the accent. */
export function InkName({ className }: { className?: string }) {
  return (
    <span className={clsx("flex min-w-0 items-baseline gap-2", className)}>
      <span className="font-display text-[17px] font-bold leading-none tracking-tight text-fg">INK <span className="text-acc">Launcher</span></span>
    </span>
  );
}
