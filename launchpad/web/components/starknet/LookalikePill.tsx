// "Look-alike" warning for a Starknet token whose ticker or name reads like $STARKPAD / a core token but which is not
// that token (launch-flow audit 2026-12-07 #1): the rule of TerminalBoard's pill (lib/starknet/lookalike.ts), shown on
// every board and on the token page.
import { lookalikeOf } from "@/lib/starknet/lookalike";

export function LookalikePill({ r, className = "" }: { r: { token?: string; symbol: string; name?: string; official?: boolean; source?: string }; className?: string }) {
  const like = lookalikeOf(r);
  if (!like) return null;
  return (
    <span title={`Not the real $${like}: a different contract with a look-alike ticker or name`} className={`shrink-0 rounded bg-red-500/20 px-1 text-[9px] font-bold uppercase text-red-300 ${className}`} data-lookalike>
      Look-alike
    </span>
  );
}
