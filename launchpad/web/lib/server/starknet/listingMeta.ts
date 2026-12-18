import "server-only";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildTokenMeta, imageInfo, logoSourceOf, type LogoCheck, type TokenMeta } from "../../starknet/listingMeta";
import { getCurveProfileImage } from "./curveProfile";
import { imageKind, launchImage } from "./launches";
import { hex64, publicUrl, tokenListEntry, type TokenListEntry } from "./tokenList";

/**
 * Per-token public metadata and the stable logo of every STARKPad launch (docs/STARKPAD_PUMPFUN_METADATA_PLAN.md steps
 * 1 and 3), for GET /api/starknet/token-meta/{address} and GET /api/starknet/token-logo/{address}.png. One source of
 * truth: the token list's built copy (lib/server/starknet/tokenList.ts), so a token is known here exactly when it is on
 * the list, and a request never reads the chain. The only store read is the stored logo itself, memoized per token
 * and logo (LOGO_TTL_MS), and only for a token on the list.
 *
 * The logo route serves ONLY images STARKPad stores (the creator's upload, checked by its magic number, or STARKPad's
 * own static logo): never a link, never a remote fetch, never SVG or HTML. It answers PNG, 512 px a side where the
 * stored image is that large (never enlarged, padded square, transparent), converted by sharp when this build has it;
 * a build without sharp serves a stored PNG as is and any other stored type under its own correct content type.
 */

export const LOGO_TTL_MS = 10 * 60_000;
const LOGO_PX = 512;
const MAX_INPUT_PIXELS = 4096 * 4096;
const CACHE_MAX_ENTRIES = 300;
const CACHE_MAX_BYTES = 48 * 1024 * 1024;
const PLATFORM_LOGO_FILE = "starkpad-512.png";

/** The public app root, e.g. https://starkpad.fun/launchpad. */
export const siteRoot = () => publicUrl("/").replace(/\/$/, "");

type Asset = { key: string; at: number; check: LogoCheck; src: { type: string; bytes: Uint8Array } | null; png?: Uint8Array | "none"; bytes: number };
const g = globalThis as unknown as { __snListingLogos?: Map<string, Asset> };
const cache = (g.__snListingLogos ??= new Map());
let cached = 0;
const forget = (k: string) => { const a = cache.get(k); if (a) { cached -= a.bytes; cache.delete(k); } };
const keep = (k: string, a: Asset) => {
  forget(k);
  cache.set(k, a);
  cached += a.bytes;
  while (cache.size > CACHE_MAX_ENTRIES || (cached > CACHE_MAX_BYTES && cache.size > 1)) forget(cache.keys().next().value!);
};
/** Test hook. */
export function resetListingLogosForTests() { cache.clear(); cached = 0; }

async function platformLogo(file: string = PLATFORM_LOGO_FILE): Promise<Uint8Array | null> {
  for (const dir of [path.join(process.cwd(), "public"), path.join(process.cwd(), "web", "public")]) {
    try { return new Uint8Array(await readFile(path.join(dir, file))); } catch { /* next */ }
  }
  return null;
}

/** A stock token's own static logo (public/logos/stocks/{TICKER}.png), taken from its logoURI on our own site and
 *  nothing else: any other URI gives null (no file is read for it). Other platform tokens use STARKPad's logo. */
export function platformLogoFile(entry: Pick<TokenListEntry, "logoURI" | "extensions">): string | null {
  if (entry.extensions.type !== "stock") return PLATFORM_LOGO_FILE;
  const m = /^\/logos\/stocks\/([A-Z]{1,6})\.png$/.exec((entry.logoURI ?? "").startsWith(siteRoot()) ? (entry.logoURI ?? "").slice(siteRoot().length) : "");
  return m ? `logos/stocks/${m[1]}.png` : null;
}

/** The stored logo's bytes (the type its magic number proves) and its check. Store errors = "unchecked" (not kept). */
async function logoAsset(entry: TokenListEntry): Promise<Asset> {
  const source = logoSourceOf(entry, siteRoot());
  const key = `${entry.address}|${entry.logoURI ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < LOGO_TTL_MS) { cache.delete(key); cache.set(key, hit); return hit; }
  let src: { type: string; bytes: Uint8Array } | null = null;
  try {
    if (source === "platform") {
      const file = platformLogoFile(entry);
      const b = file ? await platformLogo(file) : null;
      src = b ? { type: "image/png", bytes: b } : null;
      if (!src) return { key, at: Date.now(), check: { status: "unchecked" }, src: null, bytes: 0 };
    } else if (source === "upload") {
      const got = entry.extensions.type === "curve" ? await getCurveProfileImage(entry.address) : await launchImage(entry.address);
      src = got ? { type: got.type, bytes: new Uint8Array(got.bytes) } : null;
    }
  } catch {
    return { key, at: Date.now(), check: { status: "unchecked" }, src: null, bytes: 0 };
  }
  // (the stored type must be what the bytes are, and only a raster PNG / JPEG / WebP: never SVG, HTML or anything else)
  const kind = src ? imageKind(Buffer.from(src.bytes.buffer, src.bytes.byteOffset, src.bytes.byteLength)) : null;
  const info = src && kind === src.type ? imageInfo(src.bytes) : null;
  const ok = !!(src && info && info.type === src.type);
  const a: Asset = { key, at: Date.now(), check: ok ? { status: "ok", image: info! } : { status: "unreadable" }, src: ok ? src : null, bytes: ok ? src!.bytes.length : 0 };
  if (source === "upload" || source === "platform") keep(key, a);
  return a;
}

type Sharp = (typeof import("sharp"))["default"];
let sharpLib: Promise<Sharp | null> | undefined;
const loadSharp = () => (sharpLib ??= import(/* turbopackOptional: true */ "sharp").then((m) => (m.default ?? m) as unknown as Sharp, () => null));

/** The stored image as a square PNG, LOGO_PX a side at most (never enlarged); "none" = no sharp or unreadable. */
async function toPng(src: { type: string; bytes: Uint8Array }): Promise<Uint8Array | "none"> {
  const sharp = await loadSharp();
  if (!sharp) return "none";
  try {
    const open = () => sharp(src.bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", animated: false }).timeout({ seconds: 3 });
    const meta = await open().metadata();
    const w = meta.width ?? 0, h = meta.height ?? 0;
    if (!(w > 0 && h > 0)) return "none";
    const side = Math.min(LOGO_PX, Math.max(w, h));
    const out = await open().rotate().resize({ width: side, height: side, fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png({ compressionLevel: 9 }).toBuffer();
    return out.length ? new Uint8Array(out) : "none";
  } catch {
    return "none";
  }
}

/** 400: not an address; 404: not a STARKPad launch (not on the list); 503: no list yet. */
export type MetaAnswer = { status: 200; meta: TokenMeta } | { status: 400 | 404 | 503; error: string };

export async function starknetTokenMeta(addressIn: unknown): Promise<MetaAnswer> {
  const raw = String(addressIn ?? "");
  const address = raw.length <= 66 ? hex64(raw) : "";
  if (!address) return { status: 400, error: "Not a Starknet token address." };
  const got = await tokenListEntry(address);
  if (got === "unavailable") return { status: 503, error: "The token list is being built - try again shortly." };
  if (!got) return { status: 404, error: "Not a STARKPad token." };
  const source = logoSourceOf(got.entry, siteRoot());
  const check = source === "upload" || source === "platform" ? (await logoAsset(got.entry)).check : null;
  return { status: 200, meta: buildTokenMeta(got.entry, got.extras, check, siteRoot()) };
}

export type LogoAnswer =
  | { status: 200; type: string; bytes: Uint8Array; etag: string }
  | { status: 308; location: string }
  | { status: 404 | 503; error: string };

/** `file`: "0x<64 lowercase hex>.png", the one stable spelling. */
export async function starknetTokenLogo(fileIn: unknown): Promise<LogoAnswer> {
  const m = /^(0x[0-9a-f]{64})\.png$/.exec(String(fileIn ?? ""));
  const address = m ? hex64(m[1]) : "";
  if (!address || address !== m![1]) return { status: 404, error: "Not found." };
  const got = await tokenListEntry(address);
  if (got === "unavailable") return { status: 503, error: "Try again shortly." };
  if (!got) return { status: 404, error: "Not found." };
  const source = logoSourceOf(got.entry, siteRoot());
  if (source !== "upload" && source !== "platform") return { status: 404, error: "No stored logo." };
  const a = await logoAsset(got.entry);
  // (STARKPad's own static logo when this server can't read its file: the same PNG at its public path)
  const pf = source === "platform" ? platformLogoFile(got.entry) : null;
  if (source === "platform" && !a.src && pf) return { status: 308, location: publicUrl(`/${pf}`) };
  if (a.check.status === "unchecked") return { status: 503, error: "Try again shortly." };
  if (!a.src) return { status: 404, error: "No stored logo." };
  if (a.png === undefined) {
    a.png = source === "platform" ? a.src.bytes : await toPng(a.src);
    if (a.png !== "none" && a.png !== a.src.bytes && cache.get(a.key) === a) keep(a.key, { ...a, bytes: a.bytes + a.png.length });
  }
  // no converter in this build: a stored PNG as is, any other stored raster under its own (true) type
  const out = a.png !== "none" ? { type: "image/png", bytes: a.png } : a.src;
  return { status: 200, type: out.type, bytes: out.bytes, etag: `"${createHash("sha256").update(out.bytes).digest("hex").slice(0, 32)}"` };
}
