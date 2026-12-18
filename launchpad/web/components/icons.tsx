import { useId, type SVGProps } from "react";

// THE ICON SET: hand-drawn on a 24-unit grid, one family for every site. Two kinds:
//
//  OBJECT icons (flame, lock, shield, rocket, wallet...) are duotone with depth, in three layers:
//    1. the mass:  the glyph's solid shape in currentColor at 22%, so it reads in the site's own
//                  accent (UniPad pink, UniPad steel, STARKPad coral) without a colour of its own;
//    2. the gloss: the same shape filled with #ico-gloss (white at the top, clear at the middle, a
//                  little shade at the bottom): light from above, the "struck" look of the medallions.
//                  The gradient lives once per page in <MedalDefs/>; where it is absent the paint
//                  falls back to `none` and the icon is simply flat duotone;
//    3. the line:  a crisp 1.75 outline, round caps and joins, corner radius 2.5 on every box.
//  UTILITY glyphs (check, close, arrows, carets, menu) are line only and a touch heavier (2.1), so
//  they stay crisp at 12-14 px. Small solid details (eyes, keyholes, LEDs) are full currentColor.
//
// `.ico` (globals.css) adds a one-pixel contact shadow under every icon of 16 px and up. Export names
// and props are unchanged: `size` plus any SVG prop, `className` merged.

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, className, children, strokeWidth = 1.75, ...p }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={size >= 16 ? (className ? `ico ico-d ${className}` : "ico ico-d") : (className ? `ico ${className}` : "ico")}
      {...p}
    >
      {children}
    </svg>
  );
}

/** The 3D mass of a shape, no outline. `o` = face tint strength. Four layers:
 *   1. the SIDE: the same shape pushed 1.3 units down, in the accent and darkened, visible only below the
 *      face (masked by the face itself) - the extruded thickness that makes it read as a solid object;
 *   2. the FACE: the accent tint;
 *   3. the GLOSS: #ico-gloss, light from above fading to shade below (defined once per page in MedalDefs);
 *   4. the SHEEN: a soft white highlight on the upper half, the specular catch of a polished surface. */
function Mass({ d, o = 0.3 }: { d: string; o?: number }) {
  const id = `ico-m${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <>
      <mask id={id} maskUnits="userSpaceOnUse" x="-2" y="-2" width="28" height="30">
        <rect x="-2" y="-2" width="28" height="30" fill="#fff" />
        <path d={d} fill="#000" stroke="none" />
      </mask>
      <g mask={`url(#${id})`} transform="translate(0 1.3)">
        <path d={d} fill="currentColor" fillOpacity={0.62} stroke="currentColor" strokeOpacity={0.62} />
        <path d={d} fill="#000" fillOpacity={0.38} stroke="#000" strokeOpacity={0.38} />
      </g>
      <path d={d} fill="currentColor" fillOpacity={o} stroke="none" />
      <path d={d} fill="url(#ico-gloss) none" stroke="none" />
      <path d={d} fill="url(#ico-sheen) none" stroke="none" />
    </>
  );
}
/** Mass plus its outline (the common case). */
function Body({ d, o }: { d: string; o?: number }) {
  return (
    <>
      <Mass d={d} o={o} />
      <path d={d} />
    </>
  );
}
/** A solid detail (eye, LED, keyhole): full currentColor, no outline. */
const Dot = ({ cx, cy, r = 1.15, o = 1 }: { cx: number; cy: number; r?: number; o?: number }) => (
  <circle cx={cx} cy={cy} r={r} fill="currentColor" fillOpacity={o} stroke="none" />
);
const circle = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
const rect = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;

// ── object icons ────────────────────────────────────────────────────────────────────────────

export const Flame = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M12 2.6c.7 3 2.7 4.7 4.4 6.5 1.6 1.7 2.6 3.3 2.6 5.4a7 7 0 0 1-14 0c0-2.3 1.1-4.1 2.6-5.4.1 1.5.9 2.6 2 3.2-.4-3.5.6-6.9 2.4-9.7z" />
    <path d="M12 21.4a3.2 3.2 0 0 1-3.2-3.2c0-1.6 1.1-2.7 2.1-3.7.2.9.8 1.6 1.6 1.9.1-.9.6-1.7 1.2-2.3.9 1 1.5 2.3 1.5 3.9a3.2 3.2 0 0 1-3.2 3.4z" fill="currentColor" fillOpacity={0.55} stroke="none" />
  </Svg>
);

/** A picture with a plus: upload an image (a token logo). */
export const ImagePlus = (p: IconProps) => (
  <Svg {...p}>
    <Body d={rect(3, 4.5, 15, 15, 3)} />
    <path d="m3.6 16.4 4.1-4.1a1.6 1.6 0 0 1 2.3 0l4.6 4.6" />
    <Dot cx={13} cy={9} r={1.5} />
    <path d="M19.5 2.8v5.4M16.8 5.5h5.4" strokeWidth={2} />
  </Svg>
);

export const Lock = (p: IconProps) => (
  <Svg {...p}>
    <path d="M7.5 10.5V7.6a4.5 4.5 0 0 1 9 0v2.9" />
    <Body d={rect(4, 10.5, 16, 11, 3)} />
    <Dot cx={12} cy={15.3} r={1.55} />
    <path d="M12 16.6v1.9" strokeWidth={2} />
  </Svg>
);

export const ShieldCheck = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M12 2.7 19.6 5.5v6c0 4.9-3.2 8.5-7.6 10-4.4-1.5-7.6-5.1-7.6-10v-6z" />
    <path d="m8.6 12.1 2.4 2.4 4.5-4.6" strokeWidth={2} />
  </Svg>
);

/** The same shield with a keyhole: the "SAFU" seal. */
export const ShieldLock = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M12 2.7 19.6 5.5v6c0 4.9-3.2 8.5-7.6 10-4.4-1.5-7.6-5.1-7.6-10v-6z" />
    <Dot cx={12} cy={10.4} r={1.7} />
    <path d="M12 11.8v3.4" strokeWidth={2.1} />
  </Svg>
);

export const Bolt = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M13.4 2.5 4.6 13.6h6.6l-1 7.9 9.2-11.4h-6.7z" o={0.28} />
  </Svg>
);

// X (Twitter): the wordmark's two strokes, the wide one as a glossy bar.
export const XLogo = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M3.8 3.5h4.6l11.8 17H15.6z" o={0.3} />
    <path d="M20 3.5 13.5 10.9M10.5 13.3 4 20.5" strokeWidth={2} />
  </Svg>
);

// Telegram: the paper plane, folded.
export const Telegram = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M20.6 3.9 3.3 10.7c-.8.3-.8 1.4 0 1.7l4.4 1.5 1.8 5.5c.2.7 1.1.9 1.6.4l2.6-2.6 4.6 3.4c.6.4 1.4.1 1.5-.6l2.2-14.9c.2-.9-.6-1.5-1.4-1.2z" />
    <path d="m7.7 13.9 9.2-6-7 7.2" />
  </Svg>
);

// Discord: the controller face.
export const Discord = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M7.3 5.9c1.5-.5 3.1-.7 4.7-.7s3.2.2 4.7.7c1.9 2.9 2.9 6 2.8 9.5-1.4 1.1-3 1.9-4.6 2.4l-1.1-1.7c-1.2.4-2.5.5-3.8.5s-2.6-.1-3.8-.5l-1.1 1.7c-1.6-.5-3.2-1.3-4.6-2.4-.1-3.5.9-6.6 2.8-9.5z" />
    <Dot cx={9.3} cy={12.2} r={1.35} />
    <Dot cx={14.7} cy={12.2} r={1.35} />
  </Svg>
);

// Copy: two sheets, the front one solid.
export const Copy = (p: IconProps) => (
  <Svg {...p}>
    <path d="M15.5 5.6V5a2.5 2.5 0 0 0-2.5-2.5H5A2.5 2.5 0 0 0 2.5 5v8A2.5 2.5 0 0 0 5 15.5h.6" />
    <Body d={rect(8.5, 8.5, 13, 13, 2.5)} />
  </Svg>
);

export const Trending = (p: IconProps) => (
  <Svg {...p}>
    <Mass d="M3 17.6 9 11.6l4 4 7.5-7.5v12.4H3z" o={0.2} />
    <path d="M3 17.6 9 11.6l4 4 7.5-7.5" strokeWidth={2} />
    <path d="M15 8.1h5.5v5.5" strokeWidth={2} />
  </Svg>
);

// Graduated: a mortarboard.
export const Cap = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M6 11.3v4.6c3.3 2.9 8.7 2.9 12 0v-4.6L12 14.4z" o={0.16} />
    <Body d="M12 3.8 22 9l-10 5.2L2 9z" o={0.3} />
    <path d="M22 9v5.4" />
    <Dot cx={22} cy={15.4} r={1.05} />
  </Svg>
);

export const Rocket = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8.7 12.5 5.4 14.9l.7 3.6 3.4-2.2M15.3 12.5l3.3 2.4-.7 3.6-3.4-2.2" />
    <Body d="M12 2.5c3.5 2.2 5.3 6 4.8 10.4l-1.6 2.9H8.8l-1.6-2.9C6.7 8.5 8.5 4.7 12 2.5z" />
    <circle cx={12} cy={9.2} r={2} fill="currentColor" fillOpacity={0.35} />
    <path d="M10.2 18.3c.3 1.5.9 2.5 1.8 3.3.9-.8 1.5-1.8 1.8-3.3z" fill="currentColor" fillOpacity={0.6} stroke="none" />
  </Svg>
);

export const Wrench = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z" />
  </Svg>
);

export const Sparkles = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M10 3.4c.5 3.5 2.6 5.6 6.1 6.1-3.5.5-5.6 2.6-6.1 6.1-.5-3.5-2.6-5.6-6.1-6.1 3.5-.5 5.6-2.6 6.1-6.1z" o={0.28} />
    <path d="M18 14.3c.3 1.8 1.3 2.8 3.1 3.1-1.8.3-2.8 1.3-3.1 3.1-.3-1.8-1.3-2.8-3.1-3.1 1.8-.3 2.8-1.3 3.1-3.1z" fill="currentColor" stroke="none" />
    <Dot cx={18.6} cy={4.6} r={1.1} o={0.8} />
  </Svg>
);

export const Info = (p: IconProps) => (
  <Svg {...p}>
    <Body d={circle(12, 12, 9.2)} o={0.18} />
    <path d="M12 11v5.6" strokeWidth={2} />
    <Dot cx={12} cy={7.7} r={1.2} />
  </Svg>
);

export const Wallet = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5.4 6.1 15.4 3.3a1.6 1.6 0 0 1 2.1 1.5v1.3" />
    <Body d={rect(2.8, 6.1, 18.4, 14.4, 3)} />
    <Body d="M21.2 10.8h-4a2.5 2.5 0 0 0 0 5h4z" o={0.32} />
    <Dot cx={17.4} cy={13.3} r={1} />
  </Svg>
);

export const Cpu = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.5 2.5v3M14.5 2.5v3M9.5 18.5v3M14.5 18.5v3M2.5 9.5h3M2.5 14.5h3M18.5 9.5h3M18.5 14.5h3" />
    <Body d={rect(5.5, 5.5, 13, 13, 2.5)} />
    <rect x={9.4} y={9.4} width={5.2} height={5.2} rx={1.2} fill="currentColor" fillOpacity={0.6} stroke="none" />
  </Svg>
);

export const Robot = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 8V4.6M2.6 12.6v3.2M21.4 12.6v3.2" />
    <Dot cx={12} cy={3.6} r={1.3} />
    <Body d={rect(4.4, 8, 15.2, 12.2, 3.5)} />
    <Dot cx={9.2} cy={13.4} r={1.35} />
    <Dot cx={14.8} cy={13.4} r={1.35} />
    <path d="M9.6 17.1h4.8" />
  </Svg>
);

export const Gamepad = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M7 6.6h10a5 5 0 0 1 4.9 5.9l-.8 4.3a2.9 2.9 0 0 1-5 1.4L14 16.1h-4L7.9 18.2a2.9 2.9 0 0 1-5-1.4l-.8-4.3A5 5 0 0 1 7 6.6z" />
    <path d="M7.6 10v4M5.6 12h4" />
    <Dot cx={15.6} cy={10.8} r={1.15} />
    <Dot cx={17.9} cy={13.2} r={1.15} />
  </Svg>
);

export const Building = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M15.5 9.2H18a2 2 0 0 1 2 2V21h-4.5z" o={0.14} />
    <Body d="M4.5 21V5.5A2.5 2.5 0 0 1 7 3h6a2.5 2.5 0 0 1 2.5 2.5V21z" />
    <path d="M2.5 21h19M8.2 7.4h1.2M11 7.4h1.2M8.2 11h1.2M11 11h1.2M8.2 14.6h1.2M11 14.6h1.2" />
  </Svg>
);

export const Coins = (p: IconProps) => (
  <Svg {...p}>
    <Body d={circle(15.3, 15.1, 6)} o={0.14} />
    <Body d={circle(8.9, 8.9, 6.3)} o={0.28} />
    <circle cx={8.9} cy={8.9} r={3.2} strokeOpacity={0.55} />
  </Svg>
);

export const Server = (p: IconProps) => (
  <Svg {...p}>
    <Body d={rect(3, 3.5, 18, 7.5, 2.5)} />
    <Body d={rect(3, 13, 18, 7.5, 2.5)} o={0.16} />
    <Dot cx={7} cy={7.25} r={1.05} />
    <Dot cx={7} cy={16.75} r={1.05} />
    <path d="M11 7.25h6M11 16.75h6" strokeOpacity={0.55} />
  </Svg>
);

export const Users = (p: IconProps) => (
  <Svg {...p}>
    <path d="M16 4.7a3.5 3.5 0 0 1 0 6.7M18.6 14.7a5 5 0 0 1 2.9 4.5v1.3" />
    <Body d={circle(9, 8.1, 3.6)} />
    <Body d="M2.5 20.5v-1.1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1.1z" />
  </Svg>
);

export const Layers = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.6 16.9 12 21.8l9.4-4.9" />
    <path d="M2.6 12.4 12 17.3l9.4-4.9" strokeOpacity={0.8} />
    <Body d="M12 2.9 21.4 7.8 12 12.7 2.6 7.8z" o={0.3} />
  </Svg>
);

export const Globe = (p: IconProps) => (
  <Svg {...p}>
    <Body d={circle(12, 12, 9.2)} o={0.18} />
    <path d="M2.8 12h18.4M12 2.8c2.5 2.6 3.8 5.6 3.8 9.2s-1.3 6.6-3.8 9.2c-2.5-2.6-3.8-5.6-3.8-9.2S9.5 5.4 12 2.8z" />
  </Svg>
);

export const Search = (p: IconProps) => (
  <Svg {...p}>
    <Body d={circle(10.5, 10.5, 6.6)} o={0.16} />
    <path d="m15.6 15.6 5 5" strokeWidth={2.4} />
  </Svg>
);

export const Palette = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M12 3a9 9 0 0 0 0 18h1.5a2 2 0 0 0 0-4H12a1.5 1.5 0 0 1 0-3h2.5A6.5 6.5 0 0 0 21 7.5C21 5 17 3 12 3z" />
    <Dot cx={7.5} cy={10} r={1.05} />
    <Dot cx={10} cy={6.8} r={1.05} />
    <Dot cx={14} cy={6.5} r={1.05} />
    <Dot cx={17} cy={9} r={1.05} />
  </Svg>
);

/** A bell: follow / notify. */
export const Bell = (p: IconProps) => (
  <Svg {...p}>
    <Body d="M6 16.8V11a6 6 0 0 1 12 0v5.8l1.6 1.7H4.4z" />
    <path d="M10 21a2.2 2.2 0 0 0 4 0" />
  </Svg>
);

/** A five-point star: favourite / featured. */
export const Star = (p: IconProps) => (
  <Svg {...p}>
    <Body d="m12 3 2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8z" o={0.3} />
  </Svg>
);

// ── utility glyphs: line only ───────────────────────────────────────────────────────────────

export const Check = (p: IconProps) => (
  <Svg strokeWidth={2.2} {...p}>
    <path d="M5 12.6 9.6 17.2 19 7.6" />
  </Svg>
);

export const Close = (p: IconProps) => (
  <Svg strokeWidth={2.1} {...p}>
    <path d="M6.2 6.2 17.8 17.8M17.8 6.2 6.2 17.8" />
  </Svg>
);

export const CaretUp = (p: IconProps) => (
  <Svg strokeWidth={2.1} {...p}>
    <path d="m6.5 14.8 5.5-5.5 5.5 5.5" />
  </Svg>
);

export const CaretDown = (p: IconProps) => (
  <Svg strokeWidth={2.1} {...p}>
    <path d="m6.5 9.2 5.5 5.5 5.5-5.5" />
  </Svg>
);

export const Refresh = (p: IconProps) => (
  <Svg strokeWidth={2} {...p}>
    <path d="M20.4 12a8.4 8.4 0 1 1-2.5-6l2.5 2.5" />
    <path d="M20.4 3.6v4.9h-4.9" />
  </Svg>
);

export const ExternalLink = (p: IconProps) => (
  <Svg strokeWidth={2} {...p}>
    <path d="M18.5 13.6v4.9a2.5 2.5 0 0 1-2.5 2.5H6a2.5 2.5 0 0 1-2.5-2.5v-10A2.5 2.5 0 0 1 6 6h4.9" />
    <path d="M14.2 3.5h6.3v6.3M20.5 3.5 11.2 12.8" />
  </Svg>
);

export const ArrowLeft = (p: IconProps) => (
  <Svg strokeWidth={2} {...p}>
    <path d="M19 12H5.2M11.5 5.6 5.1 12l6.4 6.4" />
  </Svg>
);

export const ArrowRight = (p: IconProps) => (
  <Svg strokeWidth={2} {...p}>
    <path d="M5 12h13.8M12.5 5.6l6.4 6.4-6.4 6.4" />
  </Svg>
);

export const Menu = (p: IconProps) => (
  <Svg strokeWidth={2} {...p}>
    <path d="M4 6.5h16M4 12h16M4 17.5h10" />
  </Svg>
);

/** Two opposed arrows: flip a swap's direction. */
export const ArrowUpDown = (p: IconProps) => (
  <Svg strokeWidth={2} {...p}>
    <path d="m20.5 15.8-3.7 3.7-3.7-3.7M16.8 19.5V4.5M3.5 8.2l3.7-3.7 3.7 3.7M7.2 4.5v15" />
  </Svg>
);

/** Two sliders with knobs: trade settings (slippage), filters. */
export const Sliders = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.5 7h9M18.8 7h1.7M3.5 17h2.7M12.5 17h8" />
    <Body d={circle(15.6, 7, 2.6)} o={0.32} />
    <Body d={circle(9.4, 17, 2.6)} o={0.32} />
  </Svg>
);

/**
 * UniPad's product mark: the arched A with the inset solid P, taken VERBATIM from the two
 * paths in assets/brand/pad-production-v1/logos/svg/pad-icon-*.svg. The brand guide is
 * explicit that the construction must not be redrawn, the arch must not be adjusted
 * independently of the P, and no gradient, outline or shadow may be added inside the mark -
 * so this is a filled two-path glyph, not one of the icons above, and it does not go
 * through `Svg` (which applies a stroke, the gloss and a 24-unit box).
 *
 * `currentColor` rather than a hardcoded fill: the supplied variants are white / navy / black /
 * accent, and every place this renders sets one of those as its text colour. That keeps us
 * inside the approved variant set while still working on both the navy shell and a light card.
 *
 * The source artboard is 320x320 with the glyph inset at translate(40 55); the viewBox below
 * is the glyph's own extent so the mark optically fills the space callers give it, and callers
 * add the H/4 clear space the guide requires.
 */
export const ArcMark = ({ size = 18, className, style }: IconProps) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 240 210"
    fill="none"
    aria-hidden="true"
    className={className}
    style={style}
  >
    <path
      fill="currentColor"
      d="M0 210 C13 79 52 0 120 0 C188 0 227 79 240 210 L186 210 C179 113 157 46 120 46 C83 46 61 113 54 210 Z"
    />
    <path fill="currentColor" d="M82 210 V95 H135 C155 95 167 107 167 123 C167 140 154 151 138 151 H124 V210 Z" />
  </svg>
);

/** A tinted app-icon for a chain - colored square + network glyph, no brand logos. */
export function ChainMark({ color, size = 18 }: { color: string; size?: number }) {
  return (
    <span
      className="inline-grid shrink-0 place-items-center rounded-md"
      style={{ width: size + 8, height: size + 8, background: `${color}22`, border: `1px solid ${color}55`, color, boxShadow: "inset 0 1px 0 rgb(255 255 255 / .14), 0 2px 6px -2px rgb(0 0 0 / .6)" }}
    >
      <Globe size={size - 3} />
    </span>
  );
}
