import "server-only";
// A token logo made smaller for the size it is drawn at (2026-12-08 speed pass; lib/logoWidth.ts), for the logo
// proxy's optional ?w= (app/api/logo/route.ts). The rule of this file: it never fails a request and never throws.
// Whenever a smaller copy cannot be made the answer says so and the proxy serves the ORIGINAL bytes, as it always has:
//   "keep"  = this image stays as it is (sharp is not in this build, an SVG / icon, an animated image, more pixels
//             than the cap, already no wider than asked, unreadable, or the copy came out no smaller);
//   "later" = too busy right now (the queue is full): ask again on a later request.
// sharp is loaded on the first resize only, behind a guard: a standalone build that ships without its native binary
// keeps serving originals. At most MAX_BUSY resizes run at once (the rest wait their turn), so a cold board of logos
// never takes the server's whole thread pool.

export type Resized = Uint8Array | "keep" | "later";

/** Raster types sharp is asked to read. An SVG is never rendered here; an .ico is left alone. */
const RESIZABLE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);
/** Input cap: 2048 x 2048. A logo with more pixels goes out untouched (its bytes are capped upstream at 512 KB). */
export const MAX_INPUT_PIXELS = 2048 * 2048;
const MAX_BUSY = 2;
const MAX_WAITING = 100;

type Sharp = (typeof import("sharp"))["default"];
let lib: Promise<Sharp | null> | undefined;
/** sharp, or null when this build has none (asked once; a missing module does not appear without a restart). */
const loadSharp = () => (lib ??= import(/* turbopackOptional: true */ "sharp").then((m) => (m.default ?? m) as unknown as Sharp, () => null));

let busy = 0;
const waiting: (() => void)[] = [];
const release = () => { busy--; waiting.shift()?.(); };
/** A turn to resize: at once while fewer than MAX_BUSY run, else when one ends; null = the queue is full. */
function turn(): Promise<void> | null {
  if (busy < MAX_BUSY) { busy++; return Promise.resolve(); }
  if (waiting.length >= MAX_WAITING) return null;
  return new Promise((ok) => waiting.push(() => { busy++; ok(); }));
}

/** `bytes` (an image of `type`, already checked by the proxy) as a WebP `w` px on its shorter side, never enlarged. */
export async function resizeLogo(bytes: Uint8Array, type: string, w: number): Promise<Resized> {
  if (!RESIZABLE.has(type) || !Number.isInteger(w) || w <= 0) return "keep";
  const sharp = await loadSharp();
  if (!sharp) return "keep";
  const go = turn();
  if (!go) return "later";
  await go;
  try {
    // (libvips stops a read or resize that runs past 3 s; one frame only, so an animated file is seen by its page count)
    const open = () => sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", animated: false }).timeout({ seconds: 3 });
    const meta = await open().metadata();
    const { width = 0, height = 0 } = meta;
    if ((meta.pages ?? 1) > 1) return "keep"; // animated: the original keeps its frames
    if (!(width > 0 && height > 0) || width * height > MAX_INPUT_PIXELS) return "keep";
    if (Math.min(width, height) <= w) return "keep"; // never upscaled
    // rotate(): the EXIF orientation is applied before it is dropped (a browser applies it to the original)
    const out = await open().rotate().resize({ width: w, height: w, fit: "outside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    return out.length > 0 && out.length < bytes.length ? new Uint8Array(out) : "keep";
  } catch {
    return "keep"; // unreadable, truncated, over the pixel cap, timed out: the original
  } finally {
    release();
  }
}
