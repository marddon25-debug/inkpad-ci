// The "medallion": the one premium depth treatment every chain and token logo sits on. Pure markup
// and CSS (app/globals.css, "Medallions"), no client code, so server components and the OG image
// path can import it. Motion lives in ./MedalMotion: a delegated pointer tilt for [data-tilt]
// hosts and an in-view gate for ambient loops. The brand mark itself is never recoloured or
// distorted: the face, rim light, shadow and sheen are layers AROUND it.
//
//   .medal          isolated box, `--mc` = the brand colour as an "r g b" triplet
//   ::before        breathing brand glow (live only, z -1, runs only inside an in-view ambient host)
//   ::after         the face: dark glass from the site's own surface tokens, top-left highlight,
//                   brand rim, bottom brand bounce light, soft drop shadow
//   .medal-glyph    the mark, with the #medal-emboss SVG filter (soft shadow under, faint top rim)
//   .sheen          a specular band, moved by the pointer (tilt hosts) or swept once on hover
import clsx from "clsx";

/** Below this box size a medallion is "small": lighter shadow, no sheen, never tilts. */
export const MEDAL_TILT_MIN = 28;

/** "#rrggbb" -> "r g b" for the CSS `--mc` variable (falls back to a neutral grey). */
export function rgbTriplet(hex: string | undefined): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return "139 144 160";
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}

export function Medal({ box, color, shape = "tile", live = false, muted = false, tilt, fluid = false, className, style, children, label }: {
  /** outer size in px (ignored when `fluid`: the medallion fills its cell) */
  box: number;
  /** brand colour, #rrggbb */
  color?: string;
  shape?: "tile" | "coin";
  /** a live network: a soft breathing glow in its brand colour (only inside an ambient host) */
  live?: boolean;
  /** Coming soon / unavailable: neutral rim, desaturated mark, never moves */
  muted?: boolean;
  /** follow the nearest [data-tilt] host's pointer; default on from MEDAL_TILT_MIN up */
  tilt?: boolean;
  fluid?: boolean;
  className?: string;
  style?: React.CSSProperties;
  /** accessible name; omitted = decorative */
  label?: string;
  children: React.ReactNode;
}) {
  const small = !fluid && box < MEDAL_TILT_MIN;
  const tilts = !muted && !small && (tilt ?? true);
  return (
    <span
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      className={clsx(
        "medal",
        shape === "coin" ? "medal--coin" : "medal--tile",
        small && "medal--sm",
        live && !muted && "medal--live",
        muted && "medal--muted",
        tilts && "medal--tilt",
        className,
      )}
      style={{ ...(fluid ? { width: "100%", height: "100%" } : { width: box, height: box }), ["--mc" as string]: rgbTriplet(muted ? "#8b90a0" : color), ...style }}
    >
      <span className="medal-glyph">{children}</span>
      {!small && <span className="sheen" aria-hidden />}
    </span>
  );
}

/** The medallion's SVG filter and the icon set's gloss gradient, rendered once per page (site layout).
 *  A missing filter is ignored by the browser and the icons' gloss falls back to `none`, so a page
 *  without these still shows the plain mark and flat duotone icons. */
export function MedalDefs() {
  return (
    <svg width="0" height="0" aria-hidden focusable="false" style={{ position: "absolute", width: 0, height: 0, overflow: "hidden" }}>
      <defs>
        {/* the icon set's gloss (components/icons.tsx): light from the top, clear at the middle, a
            little shade at the bottom. Colourless, so one gradient serves every accent. */}
        <linearGradient id="ico-gloss" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.62" />
          <stop offset="0.45" stopColor="#fff" stopOpacity="0.06" />
          <stop offset="1" stopColor="#000" stopOpacity="0.3" />
        </linearGradient>
        {/* the specular catch: a soft oval of light on the upper-left of every icon's face */}
        <radialGradient id="ico-sheen" cx="0.36" cy="0.22" r="0.5">
          <stop offset="0" stopColor="#fff" stopOpacity="0.55" />
          <stop offset="0.55" stopColor="#fff" stopOpacity="0.08" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <filter id="medal-emboss" x="-25%" y="-25%" width="150%" height="150%" colorInterpolationFilters="sRGB">
          {/* soft contact shadow just under the mark: lifts it off the face */}
          <feGaussianBlur in="SourceAlpha" stdDeviation="0.7" result="blur" />
          <feOffset in="blur" dy="0.9" result="drop" />
          <feFlood floodColor="#000" floodOpacity="0.55" />
          <feComposite in2="drop" operator="in" result="shadow" />
          {/* a hairline of light on the mark's top edges (the "struck coin" rim) */}
          <feOffset in="SourceAlpha" dy="0.65" result="down" />
          <feComposite in="SourceAlpha" in2="down" operator="out" result="edge" />
          <feFlood floodColor="#fff" floodOpacity="0.3" />
          <feComposite in2="edge" operator="in" result="rim" />
          <feMerge>
            <feMergeNode in="shadow" />
            <feMergeNode in="SourceGraphic" />
            <feMergeNode in="rim" />
          </feMerge>
        </filter>
      </defs>
    </svg>
  );
}
