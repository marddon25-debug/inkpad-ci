import { proxyable } from "@/lib/logoSrc";
import { logoWidth } from "@/lib/logoWidth";
import { resizeLogo } from "@/lib/server/logoResize";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { within } from "@/lib/within";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * GET /api/logo?u=<https url> - a chain / token logo from an ALLOWLISTED provider or token-list
 * CDN (lib/logoSrc.ts LOGO_PROXY_HOSTS), served same-origin and cached. Not an open proxy:
 * any other host, scheme, port or credentials is refused, every redirect hop is re-checked
 * against the list, and only real image bytes (magic-number / <svg> checked, <= 512 KB) are
 * passed on. An SVG with any active content is refused, and SVGs go out as attachments with
 * nosniff (see svgIsInert: next.config's site CSP replaces the sandbox CSP set here). Any failure is a plain 404 and the <img> falls back to a generated mark.
 *
 * Optional &w=<48|96|128|192> (lib/logoWidth.ts; any other value is ignored): the same logo as a WebP copy that wide
 * (2026-12-08: 512 px files drawn at 44 px, ~25 KB -> ~2 KB). The copy is made from the bytes that already passed
 * every check above, once per fetched original, and kept in this cache under its own key. Whenever it cannot be made
 * (lib/server/logoResize.ts: no sharp in this build, an SVG, an animated or oversized image, already that small, too
 * busy) the ORIGINAL bytes go out exactly as without &w=: never an error.
 */
const MAX_BYTES = 512 * 1024;
const TTL_MS = 6 * 3600_000;
const MISS_TTL_MS = 10 * 60_000;
/** The same for a picture whose host only did not give it this time (busy, down, too slow): on INK Launcher it is asked
 *  for again soon, and the browser is not told to remember that there was none. */
const LATER_MS = INKPAD_SITE ? 20_000 : MISS_TTL_MS;
// Entries = originals + their sized copies + misses (was 600: fewer than the logos one board lists, so they evicted
// each other). Memory is bounded by MAX_CACHE_BYTES, not by this: a sized copy is ~2 KB, an original ~25 KB, and the
// least recently used go first, so the small copies people load stay while untouched originals fall out.
const MAX_ENTRIES = 4_000;
const MAX_CACHE_BYTES = 48 * 1024 * 1024;
/** How long a request waits for its sized copy before it is sent the original (the copy still lands in the cache). */
const RESIZE_WAIT_MS = 2_000;

type Hit = { at: number; bytes: Uint8Array; type: string } | { at: number; miss: true; /** its host did not say that there is none */ later?: boolean };
type ImageHit = Extract<Hit, { bytes: Uint8Array }>;
const g = globalThis as unknown as { __logoCache?: Map<string, Hit>; __logoCacheBytes?: number; __logoInflight?: Map<string, Promise<Hit>>; __logoResizing?: Map<string, Promise<Hit | null>> };
const cache = (g.__logoCache ??= new Map());
const inflight = (g.__logoInflight ??= new Map());
const resizing = (g.__logoResizing ??= new Map());
g.__logoCacheBytes ??= 0;

function remember(url: string, hit: Hit) {
  const old = cache.get(url);
  if (old && "bytes" in old) g.__logoCacheBytes! -= old.bytes.length;
  cache.delete(url);
  cache.set(url, hit);
  if ("bytes" in hit) g.__logoCacheBytes! += hit.bytes.length;
  // Oldest first (Map keeps insertion order; a read re-inserts, so this is LRU).
  for (const [k, v] of cache) {
    if (cache.size <= MAX_ENTRIES && g.__logoCacheBytes! <= MAX_CACHE_BYTES) break;
    cache.delete(k);
    if ("bytes" in v) g.__logoCacheBytes! -= v.bytes.length;
  }
}

/** The image type from the bytes themselves (never trust the upstream content-type alone). */
function sniff(b: Uint8Array): string | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66)) return "image/avif";
  if (at(0, 0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  const head = new TextDecoder().decode(b.subarray(0, 1024)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (head.startsWith("<svg") || ((head.startsWith("<?xml") || head.startsWith("<!--") || head.startsWith("<!doctype svg")) && head.includes("<svg"))) {
    return svgIsInert(new TextDecoder().decode(b)) ? "image/svg+xml" : null;
  }
  return null;
}

/**
 * An SVG served from OUR origin must be inert: the site-wide CSP from next.config replaces this
 * route's sandboxing CSP, so a scripted SVG opened directly at /api/logo?u=... would run as us.
 * A logo needs none of these, so any SVG carrying them is refused outright (no sanitizing), and
 * every SVG is also sent as an attachment (an <img> ignores that; a direct visit downloads it).
 */
const SVG_ACTIVE = /<\s*(script|foreignobject|iframe|embed|object|audio|video|animate|set|handler|listener|a)\b|\bon[a-z]+\s*=|javascript:|<!entity|(?:xlink:)?href\s*=\s*(?!["']?\s*(?:#|data:image\/(?:png|jpe?g|gif|webp);))/i;
export function svgIsInert(text: string): boolean {
  return !SVG_ACTIVE.test(text);
}

async function fetchLogo(url: string): Promise<Hit> {
  let next = url;
  for (let hop = 0; hop < 3; hop++) {
    if (!proxyable(next)) return { at: Date.now(), miss: true };
    const r = await fetch(next, {
      redirect: "manual",
      cache: "no-store",
      headers: { accept: "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8", "user-agent": "Mozilla/5.0 (logo-proxy)" },
      signal: AbortSignal.timeout(8_000),
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      await r.body?.cancel().catch(() => {});
      if (!loc) break;
      next = new URL(loc, next).toString();
      continue;
    }
    if (!r.ok || !r.body) { await r.body?.cancel().catch(() => {}); return { at: Date.now(), miss: true, later: r.status !== 404 && r.status !== 410 }; }
    if (Number(r.headers.get("content-length") ?? 0) > MAX_BYTES) { await r.body.cancel().catch(() => {}); break; }
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_BYTES) { await reader.cancel().catch(() => {}); return { at: Date.now(), miss: true }; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(n);
    let o = 0;
    for (const c of chunks) { bytes.set(c, o); o += c.length; }
    const type = sniff(bytes);
    if (!type) break;
    return { at: Date.now(), bytes, type };
  }
  return { at: Date.now(), miss: true };
}

const notFound = (later = false) =>
  new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": later ? "no-store" : "public, max-age=600", "x-content-type-options": "nosniff" } });

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const url = q.get("u") ?? "";
  if (url.length > 1024 || !proxyable(url)) return notFound();
  // &w=: a sized copy made earlier is served without touching the original. Its key can never be a logo URL's
  // ("w96|https://..." is not a URL), and its age is its original's, so both expire together.
  const w = logoWidth(q.get("w"));
  const wkey = w ? `w${w}|${url}` : "";
  const small = w ? cache.get(wkey) : undefined;
  if (small && "bytes" in small && Date.now() - small.at < TTL_MS) {
    remember(wkey, small);
    return image(small);
  }
  let hit = cache.get(url);
  const fresh = hit && Date.now() - hit.at < ("miss" in hit ? (hit.later ? LATER_MS : MISS_TTL_MS) : TTL_MS);
  if (hit && fresh) {
    remember(url, hit);
  } else {
    // Upstream fetches (cache misses) are budgeted per caller; cached logos are free.
    if (!inflight.has(url) && !rateLimit(`logo:${callerIp(req)}`, 400, 5 * 60_000)) {
      return hit && "bytes" in hit ? image(hit) : new Response("Too many requests", { status: 429 });
    }
    let p = inflight.get(url);
    if (!p) {
      // (everybody who wants this picture waits for this one read: should it never end, lib/within.ts, it is given up)
      p = within(fetchLogo(url), INKPAD_SITE ? 10_000 : 30_000).catch((): Hit => ({ at: Date.now(), miss: true, later: true })).finally(() => inflight.delete(url));
      inflight.set(url, p);
    }
    const got = await p;
    // A failed refresh keeps serving the last good copy.
    hit = "miss" in got && hit && "bytes" in hit ? hit : got;
    remember(url, hit);
  }
  if (INKPAD_SITE && "miss" in hit && hit.later) return notFound(true);
  if (!("bytes" in hit)) return notFound();
  return w ? sized(wkey, hit, w) : image(hit);
}

/** The logo `w` px wide: a WebP copy made once per fetched original (lib/server/logoResize.ts), kept under `key`.
 *  Whatever stops that, the answer is the original image, as without &w=. */
async function sized(key: string, hit: ImageHit, w: number): Promise<Response> {
  const have = cache.get(key);
  // made from this very original (a failed refresh keeps serving both)
  if (have && "bytes" in have && have.at === hit.at) { remember(key, have); return image(have); }
  // this image stays as it is (an SVG, animated, already small, no sharp): not tried again for MISS_TTL_MS
  if (have && "miss" in have && Date.now() - have.at < MISS_TTL_MS) return image(hit);
  let p = resizing.get(key);
  if (!p) {
    p = resizeLogo(hit.bytes, hit.type, w)
      .catch(() => "keep" as const)
      .then((r): Hit | null => {
        if (r === "later") return null;
        const made: Hit = r === "keep" ? { at: Date.now(), miss: true } : { at: hit.at, bytes: r, type: "image/webp" };
        remember(key, made);
        return made;
      })
      .finally(() => resizing.delete(key));
    resizing.set(key, p);
  }
  let t: ReturnType<typeof setTimeout> | undefined;
  const got = await Promise.race([p, new Promise<null>((ok) => { t = setTimeout(() => ok(null), RESIZE_WAIT_MS); })]).catch(() => null).finally(() => clearTimeout(t));
  if (got && "bytes" in got) return image(got);
  // The original. When the copy is only late (busy, slow) it is cached briefly, so the next view gets the small one.
  return image(hit, !got);
}

function image(hit: { bytes: Uint8Array; type: string }, brief = false) {
  return new Response(Buffer.from(hit.bytes), {
    status: 200,
    headers: {
      "content-type": hit.type,
      ...(hit.type === "image/svg+xml" ? { "content-disposition": 'attachment; filename="logo.svg"' } : {}),
      "cache-control": brief ? "public, max-age=300" : "public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}
