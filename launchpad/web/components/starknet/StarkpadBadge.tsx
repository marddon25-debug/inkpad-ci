import type { ReactNode } from "react";
import { StarkpadMark } from "./CurveChart";

/** The STARKPad mark on a token logo's corner (pump.fun-style pill): shown on tokens launched on
 *  STARKPad, everywhere a token appears (board, token header, portfolio). */
export function StarkpadBadge({ on, size, children, ring = "#0b0b45" }: { on: boolean; size: number; children: ReactNode; ring?: string }) {
  if (!on) return <>{children}</>;
  return (
    <span className="relative inline-flex shrink-0">
      {children}
      <span title="Launched on STARKPad" aria-label="Launched on STARKPad" role="img" className="absolute -bottom-1 -right-1 rounded-[5px]" style={{ boxShadow: `0 0 0 2px ${ring}` }} data-starkpad-badge>
        <StarkpadMark size={Math.max(12, Math.round(size * 0.42))} />
      </span>
    </span>
  );
}
