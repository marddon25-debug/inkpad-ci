// The logo a launch carries. It is written on the chain with the token and never changes, and every page shows this one
// copy, so it has to be tiny (`cap` characters of data URI) and still sharp: the largest copy that fits is taken.
// A browser that cannot write WebP answers a PNG instead: that is Safari, so every iPhone and the browser inside each
// phone wallet there. A photo as a PNG is several times the cap and was refused; there it is written as a JPEG.
// The choice (inkLogoPick) and the trim (inkLogoBare) are pure and tested in scripts/inkpad-logo.test.mjs; the drawing
// needs a browser.

export type InkLogoType = "image/webp" | "image/jpeg" | "image/png";
/** Writes the picture as `type`, `px` dots wide and high, at quality `q`. */
export type InkLogoWrite = (type: InkLogoType, px: number, q: number) => string;

/** Size and quality, best first. */
const TRIES: readonly (readonly [px: number, q: number])[] = [[96, 0.72], [96, 0.56], [80, 0.62], [64, 0.68], [56, 0.64], [48, 0.58], [40, 0.5]];
/** A see-through logo where only PNG can keep it so: under 48 dots it is a blur, and a JPEG on white is the better logo. */
const CLEAR_TRIES = [80, 64, 56, 48] as const;

/** The best copy of at most `cap` characters. `most` = the picture's own size: it is never blown up past it. When nothing
 *  fits, the smallest copy (the caller says no to it). */
export function inkLogoPick(write: InkLogoWrite, p: { webp: boolean; clear: boolean; most: number }, cap: number): string {
  const at = (px: number) => Math.max(40, Math.min(px, Math.round(p.most)));
  if (!p.webp && p.clear) for (const px of CLEAR_TRIES) { const out = write("image/png", at(px), 1); if (out.length <= cap) return out; }
  let last = "";
  for (const [px, q] of TRIES) {
    last = write(p.webp ? "image/webp" : "image/jpeg", at(px), q);
    if (last.length <= cap) return last;
  }
  return last;
}

/** The picture without its colour profile. Chrome writes one into every picture a canvas makes: 456 bytes, a quarter of the
 *  room a logo has, to say "sRGB", which is how a picture without one is read anyway. A file that is not laid out as
 *  expected comes back as it was. */
export function inkLogoBare(uri: string): string {
  try {
    const head = uri.slice(0, uri.indexOf(",") + 1), b = Uint8Array.from(atob(uri.slice(head.length)), (c) => c.charCodeAt(0));
    const tag = (i: number) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]), keep: Uint8Array[] = [];
    let i = 0;
    if (tag(0) === "RIFF" && tag(8) === "WEBP") {
      // 12 bytes, then parts: tag, length (low byte first), content, filled up to an even length
      for (i = 12; i < b.length;) {
        const n = b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24), end = i + 8 + n + (n & 1);
        if (n < 0 || !(end <= b.length)) return uri;
        const part = b.slice(i, end);
        if (tag(i) === "VP8X") part[8] &= ~0x20; // (its note that a profile follows)
        if (tag(i) !== "ICCP") keep.push(part);
        i = end;
      }
      const size = 4 + keep.reduce((s, p) => s + p.length, 0), first = b.slice(0, 12);
      for (let k = 0; k < 4; k++) first[4 + k] = (size >> (8 * k)) & 255;
      keep.unshift(first);
    } else if (b[0] === 0xff && b[1] === 0xd8) {
      // parts up to the picture itself (ff da): ff, kind, length (high byte first, counting itself); the profile is kind e2
      keep.push(b.slice(0, 2));
      for (i = 2; b[i + 1] !== 0xda;) {
        const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
        if (b[i] !== 0xff || !(end > i + 3 && end < b.length)) return uri;
        if (b[i + 1] !== 0xe2) keep.push(b.slice(i, end));
        i = end;
      }
      keep.push(b.slice(i));
    } else if (b[0] === 0x89 && tag(1).startsWith("PNG")) {
      // 8 bytes, then parts: length (high byte first), tag, content, check sum
      keep.push(b.slice(0, 8));
      for (i = 8; i < b.length;) {
        const n = (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3], end = i + 12 + n;
        if (n < 0 || !(end <= b.length)) return uri;
        if (tag(i + 4) !== "iCCP") keep.push(b.slice(i, end));
        i = end;
      }
    } else return uri;
    let s = "";
    for (const p of keep) for (const v of p) s += String.fromCharCode(v);
    return head + btoa(s);
  } catch { return uri; }
}

const board = (px: number) => { const c = document.createElement("canvas"); c.width = c.height = px; const x = c.getContext("2d"); if (!x) throw new Error("no canvas"); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = "high"; return { c, x }; };

const BIG = 512;
/** The picture on a large square: a see-through logo stands whole in it, a photo fills it (the site shows a round coin). */
function squared(img: HTMLImageElement, clear: boolean): HTMLCanvasElement {
  const { c, x } = board(BIG), k = (clear ? Math.min : Math.max)(BIG / img.naturalWidth, BIG / img.naturalHeight), w = img.naturalWidth * k, h = img.naturalHeight * k;
  x.drawImage(img, (BIG - w) / 2, (BIG - h) / 2, w, h);
  return c;
}
/** That square at `px`, halved step by step: one jump from a phone's thousands of dots to 96 skips most of them, and the
 *  logo looks torn. `paper` is what a JPEG, which has no see-through, shows behind it. */
function shrunk(big: HTMLCanvasElement, px: number, paper: string | null): HTMLCanvasElement {
  let from = big;
  for (let side = BIG; side > px;) {
    side = Math.max(px, side / 2);
    const { c, x } = board(side);
    if (side === px && paper) { x.fillStyle = paper; x.fillRect(0, 0, px, px); }
    x.drawImage(from, 0, 0, side, side);
    from = c;
  }
  return from;
}

/** Whether anything shows through the picture (more than a stray dot). Unsure = yes, which only keeps it whole. */
function seeThrough(img: HTMLImageElement): boolean {
  try {
    const { x } = board(64);
    x.drawImage(img, 0, 0, 64, 64);
    const d = x.getImageData(0, 0, 64, 64).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 245) n++;
    return n > 20;
  } catch { return true; }
}

function opened(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image(), done = () => URL.revokeObjectURL(url);
    img.onload = () => { done(); if (img.naturalWidth && img.naturalHeight) resolve(img); else reject(new Error("no dimensions")); };
    img.onerror = () => { done(); reject(new Error("bad image")); };
    img.src = url;
  });
}

/** A picture file as the logo a launch carries: a data URI of at most `cap` characters, or the smallest there is. */
export async function inkLogoFromFile(file: File, cap: number): Promise<string> {
  const img = await opened(file), clear = seeThrough(img), big = squared(img, clear);
  const webp = board(1).c.toDataURL("image/webp").startsWith("data:image/webp");
  return inkLogoPick((type, px, q) => inkLogoBare(shrunk(big, px, type === "image/jpeg" ? "#ffffff" : null).toDataURL(type, q)), { webp, clear, most: Math.max(img.naturalWidth, img.naturalHeight) }, cap);
}
