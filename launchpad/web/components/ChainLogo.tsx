// A chain's logo on its medallion (or bare), with a remote provider logo when one is given.
// The marks themselves live in ./ChainMarks (pure SVG, no client code: OG images draw them too);
// the medallion (depth face, rim light, sheen, tilt, live glow) lives in ./Medal.
import { familyOf, providerFamily, chainDisplayName } from "@/lib/chainFamily";
import { RemoteImg } from "@/components/TokenAvatar";
import { ChainMark, hex7, type MarkGround } from "@/components/ChainMarks";
import { Medal } from "@/components/Medal";
import { localChainLogo } from "@/lib/coinLogos";

export { ChainMark };

/**
 * A chain's logo on its medallion (the box is `size + 8` px for a tile, `size + 6` for a coin; the
 * glyph is `size`). `label` is the accessible name ("Base logo"); `src` is a provider logo URL,
 * loaded same-origin through /api/logo when its host is allowlisted, with our mark (or the
 * lettered disc) on any failure. `bare` drops the medallion and renders the glyph alone at exactly
 * `size` px, for inline text (`ground` then says what it sits on; every site is dark).
 *
 * Motion is opt-in and CSS-only: `live` breathes a glow in the brand colour (inside a
 * [data-ambient] host that is on screen), and a medallion of 28 px or more tilts toward the
 * pointer of its nearest [data-tilt] host. `muted` (Coming soon) is desaturated and never moves.
 */
export function ChainLogo({ chainKey, color, size = 18, muted = false, label, src, bare = false, provider = false, chainId, live = false, tilt, shape = "tile", fluid = false, ground = "dark" }: {
  chainKey: string; color?: string; size?: number; muted?: boolean; label?: string; src?: string; bare?: boolean;
  provider?: boolean; chainId?: number | string | null;
  live?: boolean; tilt?: boolean; shape?: "tile" | "coin"; fluid?: boolean; ground?: MarkGround;
}) {
  // where a provider logo would load (bridge pickers), the core chains use our local file instead (lib/coinLogos.ts)
  if (src) src = localChainLogo(chainKey, chainId) ?? src;
  const fam = provider ? providerFamily(chainKey, chainId) : familyOf(chainKey);
  const name = label || chainDisplayName(chainKey);
  const tint = muted ? "#8b90a0" : hex7(color, fam);
  const glyph = <ChainMark chainKey={chainKey} label={name} size={size} color={color} muted={muted} provider={provider} chainId={chainId} ground={bare ? ground : "dark"} />;
  const remote = src ? (
    <RemoteImg src={src} alt="" size={size} className="rounded-full object-cover" fallback={glyph} />
  ) : glyph;
  if (bare) {
    // `muted` = an unavailable chain. `.mark-muted` maps the mark into a light grey band
    // (grayscale + compressed contrast + lift) instead of plain grayscale, which turned dark
    // brand colours (Base blue, Arc, Polygon) into near-black on a dark ground.
    return (
      <span role="img" aria-label={`${name} logo`} className={muted ? "mark-muted inline-grid shrink-0 place-items-center align-[-0.15em]" : "inline-grid shrink-0 place-items-center align-[-0.15em]"}
        style={{ width: size, height: size }}>
        {remote}
      </span>
    );
  }
  return (
    <Medal box={size + (shape === "coin" ? 6 : 8)} color={tint} shape={shape} live={live} muted={muted} tilt={tilt} fluid={fluid} label={`${name} logo`}>
      {remote}
    </Medal>
  );
}
