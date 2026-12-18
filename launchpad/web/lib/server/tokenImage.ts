import "server-only";
import { createHash } from "node:crypto";
import { kvLoad, kvSave } from "./kv";

/** TOKEN IMAGES FOR THE MOVE LAUNCHPADS.
 *
 * An Aptos or Sui token stores its image as a URL on chain (https/ipfs/ar, a few hundred bytes at
 * most), where the EVM pad embeds a small data URI in its metadata. So a creator who uploads a
 * picture needs somewhere that URL can point. This keeps it deliberately narrow:
 *   • raster images only (PNG, JPEG, WebP, GIF), checked by their magic bytes, never by the
 *     declared type; no SVG, because an SVG is a document that can carry script;
 *   • at most 96 KB (the page shrinks the picture before upload);
 *   • stored under the SHA-256 of the bytes, so an id names exactly one image forever and the
 *     same picture uploaded twice is one record;
 *   • served with nosniff and a CSP that allows nothing, so the bytes can only ever render as an
 *     image even if a browser were talked into opening the URL directly.
 */
export const TOKEN_IMAGE_MAX_BYTES = 96 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type TokenImageType = (typeof TYPES)[number];

export function sniffImage(bytes: Uint8Array): TokenImageType | null {
  const at = (i: number, ...v: number[]) => v.every((b, k) => bytes[i + k] === b);
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (bytes.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return "image/gif";
  return null;
}

/** Parse and validate an uploaded data URI. Throws a message fit for the creator. */
export function parseImageDataUri(dataUri: unknown): { bytes: Uint8Array; type: TokenImageType; id: string } {
  const text = typeof dataUri === "string" ? dataUri : "";
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(text);
  if (!m) throw new Error("Upload a PNG, JPEG, WebP or GIF image.");
  const bytes = new Uint8Array(Buffer.from(m[2], "base64"));
  if (bytes.length === 0) throw new Error("That image is empty.");
  if (bytes.length > TOKEN_IMAGE_MAX_BYTES) throw new Error(`That image is ${Math.ceil(bytes.length / 1024)} KB; the limit is ${TOKEN_IMAGE_MAX_BYTES / 1024} KB.`);
  const type = sniffImage(bytes);
  if (!type) throw new Error("That file is not a PNG, JPEG, WebP or GIF image.");
  const id = createHash("sha256").update(bytes).digest("hex");
  return { bytes, type, id };
}

const key = (id: string) => `timg:v1:${id}`;

export async function saveTokenImage(bytes: Uint8Array, type: TokenImageType, id: string): Promise<void> {
  await kvSave(key(id), { type, b64: Buffer.from(bytes).toString("base64") });
}

// The id IS the sha256 of the bytes, so a verified image never changes: keep it in memory (recency order, ~48 MB)
// instead of re-reading the KV blob every 3 s per machine (200 images on screen were ~130 KV GETs/s).
const imageMemo = new Map<string, { type: TokenImageType; bytes: Uint8Array }>();
let imageMemoBytes = 0;
const IMAGE_MEMO_MAX = 48 * 1024 * 1024;
export async function loadTokenImage(id: string): Promise<{ type: TokenImageType; bytes: Uint8Array } | null> {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const hit = imageMemo.get(id);
  if (hit) { imageMemo.delete(id); imageMemo.set(id, hit); return hit; }
  const got = await readTokenImage(id);
  if (got) {
    imageMemo.set(id, got);
    imageMemoBytes += got.bytes.length;
    for (const [k, v] of imageMemo) { if (imageMemoBytes <= IMAGE_MEMO_MAX) break; imageMemo.delete(k); imageMemoBytes -= v.bytes.length; }
  }
  return got;
}
async function readTokenImage(id: string): Promise<{ type: TokenImageType; bytes: Uint8Array } | null> {
  const rec = await kvLoad<{ type?: string; b64?: string } | null>(key(id), null);
  if (!rec?.b64 || !TYPES.includes(rec.type as TokenImageType)) return null;
  const bytes = new Uint8Array(Buffer.from(rec.b64, "base64"));
  // Re-check on the way out: what is served must be the image the id names, and an image.
  if (createHash("sha256").update(bytes).digest("hex") !== id || sniffImage(bytes) !== rec.type) return null;
  return { type: rec.type as TokenImageType, bytes };
}
