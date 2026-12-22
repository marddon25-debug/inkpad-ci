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

/** "INK Launcher": the name in the heading type, its second word in the accent. */
export function InkName({ className }: { className?: string }) {
  return (
    <span className={clsx("flex min-w-0 items-baseline gap-2", className)}>
      <span className="font-display text-[17px] font-bold leading-none tracking-tight text-fg">INK <span className="text-acc">Launcher</span></span>
    </span>
  );
}

/** The mark's three columns on their own, for a coin or a drop that carries it. */
export function InkBars({ size = 48, ...rest }: { size?: number } & React.SVGProps<SVGSVGElement>) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" {...rest}>
      <path d="M14.5 58V36A5 5 0 0 1 24.5 36V58ZM27 58V17A5 5 0 0 1 37 17V58ZM39.5 58V27.5A5 5 0 0 1 49.5 27.5V58Z" fill="currentColor" />
    </svg>
  );
}
/** ETH's diamond, one colour. */
export function InkEth({ size = 30, ...rest }: { size?: number } & React.SVGProps<SVGSVGElement>) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" {...rest}><path fill="currentColor" d="M12 2 5.6 12.3 12 16l6.4-3.7L12 2Zm0 20 6.4-8.4L12 17.3l-6.4-3.7L12 22Z" /></svg>;
}
