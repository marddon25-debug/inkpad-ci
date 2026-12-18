// Sized token logos (2026-12-08 speed pass): the listed logos are 512 px files (~25 KB each) drawn at 20-64 px. The
// same-origin logo proxy (app/api/logo/route.ts) takes an optional ?w= and answers a WebP copy that wide instead
// (~2 KB at 96 px). Only the widths below exist, so one logo never holds more than four copies in the proxy's cache;
// any other value is ignored (the original bytes, as without it). Client-safe and pure: no imports.

export const LOGO_WIDTHS = [48, 96, 128, 192] as const;

/** A request's `w`: one of LOGO_WIDTHS written exactly ("96"), else 0 = ignored. */
export function logoWidth(v: string | null | undefined): number {
  return LOGO_WIDTHS.find((w) => String(w) === v) ?? 0;
}

/** The width to ask for a logo drawn `size` CSS px wide: the smallest listed one that covers it on a 2x screen
 *  (44 px -> 96). 0 = none does (over 96 px) or the size is unknown: ask for the original. */
export function logoWidthFor(size: number): number {
  if (!Number.isFinite(size) || !(size > 0)) return 0;
  return LOGO_WIDTHS.find((w) => w >= Math.ceil(size * 2)) ?? 0;
}

/** A logoSrc() answer (lib/logoSrc.ts) with the width added when it goes through the logo proxy. Everything else
 *  (a data: image, an app path such as a stored upload, a direct link, "") comes back unchanged. */
export function sizedLogoSrc(src: string, size: number): string {
  const w = logoWidthFor(size);
  return w && /^\/(?:[^?#]*\/)?api\/logo\?u=[^&#]+$/.test(src) ? `${src}&w=${w}` : src;
}
