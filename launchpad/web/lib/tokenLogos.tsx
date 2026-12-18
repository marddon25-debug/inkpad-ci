// Built-in marks for canonical assets, drawn inline.
//
// WHY NOT A URL: `Avatar` accepts a creator logo only as a base64 RASTER data-URI, validated
// server-side, and that restriction is load-bearing - it is what stops an uploaded "logo"
// from being an SVG carrying script, or a remote URL that phones home with every page view.
// These marks are neither: they are constants in this bundle, so they take a separate,
// trusted path rather than widening the rule that guards user input.
//
// Arc has exactly one canonical asset today. Its own tokens are launches whose creators
// upload an image, which flows through `Avatar`'s existing logo branch; the v2 pairs carry
// memecoins with no registry to look anything up in. So this is deliberately a short list
// rather than a token-list fetch that would be mostly misses.
import type { JSX } from "react";

/** Circle USDC. Blue disc, white dollar glyph with the two stems through it. */
function Usdc({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label="USDC logo" className="shrink-0 rounded-full ring-1 ring-white/10">
      <circle cx="16" cy="16" r="16" fill="#2775CA" />
      <path
        fill="#fff"
        d="M20.3 18.6c0-2.3-1.4-3.1-4.1-3.4-1.9-.3-2.3-.8-2.3-1.6s.6-1.4 1.8-1.4c1.1 0 1.7.4 2 1.3a.5.5 0 0 0 .4.3h1a.4.4 0 0 0 .4-.4v-.1a3 3 0 0 0-2.7-2.4v-1.4a.4.4 0 0 0-.4-.4h-.9a.4.4 0 0 0-.4.4v1.4c-1.9.3-3.1 1.5-3.1 3.1 0 2.2 1.3 3 4 3.4 1.8.3 2.4.7 2.4 1.7s-.9 1.6-2 1.6c-1.6 0-2.1-.7-2.3-1.6a.4.4 0 0 0-.4-.3h-1a.4.4 0 0 0-.4.4v.1c.2 1.5 1.2 2.6 3.3 2.9v1.4c0 .2.2.4.4.4h.9a.4.4 0 0 0 .4-.4v-1.4c2-.4 3.2-1.6 3.2-3.3z"
      />
      <path
        fill="#fff"
        d="M12.9 25.5a10 10 0 0 1 0-19 .5.5 0 0 0 .3-.5v-.8c0-.2-.1-.4-.3-.4h-.1a11.7 11.7 0 0 0 0 22.4h.1c.2 0 .3-.2.3-.4v-.8a.5.5 0 0 0-.3-.5zm6.3-20.7h-.1c-.2 0-.3.2-.3.4v.8c0 .2.1.4.3.5a10 10 0 0 1 0 19 .5.5 0 0 0-.3.5v.8c0 .2.1.4.3.4h.1a11.7 11.7 0 0 0 0-22.4z"
      />
    </svg>
  );
}

/** address (lowercase) -> mark. Keyed by address, not symbol: "USDC" is a name anyone can
 *  mint, and a launch called USDC must NOT borrow Circle's mark. */
const MARKS: Record<string, (p: { size: number }) => JSX.Element> = {
  // Arc (5042): USDC is the gas token AND the base asset.
  "0x3600000000000000000000000000000000000000": Usdc,
};

export function builtinMark(address: string | undefined, size: number): JSX.Element | null {
  if (!address) return null;
  const M = MARKS[address.toLowerCase()];
  return M ? <M size={size} /> : null;
}

export const hasBuiltinMark = (address?: string) => !!address && !!MARKS[address.toLowerCase()];
