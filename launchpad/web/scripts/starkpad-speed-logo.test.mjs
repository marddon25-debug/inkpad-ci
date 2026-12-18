// STARKPad speed pass 2026-12-08, item 3: sized token logos. lib/logoWidth.ts (the width allowlist + what an avatar
// asks for), lib/server/logoResize.ts (the guarded resize) and /api/logo's optional &w= (app/api/logo/route.ts), offline.
// The proxy is shared by every brand: whenever a smaller copy cannot be made it must answer the ORIGINAL bytes.
// (the build without sharp: scripts/starkpad-speed-logo-nosharp.test.mjs)
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const W = await import("../lib/logoWidth.ts");
const { logoSrc } = await import("../lib/logoSrc.ts");
// sharp is an optional native module: where it is not installed the resize tests are SKIPPED (named below), not passed
const sharp = await import("sharp").then((m) => m.default ?? m, () => null);
const noSharp = sharp ? false : "sharp is not installed here: the resize itself was not exercised";

test("width allowlist: 48 / 96 / 128 / 192 written exactly; anything else is ignored", () => {
  assert.deepEqual([...W.LOGO_WIDTHS], [48, 96, 128, 192]);
  for (const w of W.LOGO_WIDTHS) assert.equal(W.logoWidth(String(w)), w);
  for (const v of [null, undefined, "", "0", "1", "47", "49", "95", "97", "100", "256", "512", "4096", "096", "96.0", "96px", " 96", "9e1", "0x60", "-96", "NaN", "Infinity", "96,48", "all"]) assert.equal(W.logoWidth(v), 0, String(v));
});

test("an avatar asks for the smallest width that covers its size at 2x (44 px -> 96); over 96 px: the original", () => {
  for (const [size, w] of [[12, 48], [16, 48], [20, 48], [24, 48], [25, 96], [28, 96], [36, 96], [40, 96], [44, 96], [48, 96], [49, 128], [64, 128], [65, 192], [96, 192], [97, 0], [256, 0]]) assert.equal(W.logoWidthFor(size), w, `${size} px`);
  for (const bad of [0, -4, NaN, Infinity, undefined]) assert.equal(W.logoWidthFor(bad), 0);
  // only a URL that goes through the proxy gets the width; everything else is untouched
  const proxied = logoSrc("https://starklaunchy.fun/api/assets/token-logos/abc");
  assert.match(proxied, /\/api\/logo\?u=https%3A%2F%2Fstarklaunchy\.fun%2F/);
  assert.equal(W.sizedLogoSrc(proxied, 44), `${proxied}&w=96`);
  assert.equal(W.sizedLogoSrc(proxied, 20), `${proxied}&w=48`);
  assert.equal(W.sizedLogoSrc(proxied, 200), proxied, "larger than any listed width: the original");
  assert.equal(W.sizedLogoSrc(`${proxied}&w=96`, 20), `${proxied}&w=96`, "never added twice");
  assert.equal(W.sizedLogoSrc("/launchpad/api/logo?u=https%3A%2F%2Fqubyt.fun%2Fipfs%2Fx", 44), "/launchpad/api/logo?u=https%3A%2F%2Fqubyt.fun%2Fipfs%2Fx&w=96", "under a base path too");
  for (const other of ["", "data:image/png;base64,AAAA", "/starkpad-512.png", "/launchpad/api/starknet/launches?image=0x1&v=2", "https://ipfs.io/ipfs/Qm/api/logo?u=x", "https://example.com/a.png"]) assert.equal(W.sizedLogoSrc(other, 44), other, other);
});

test("TokenAvatar asks for the sized copy; other RemoteImg callers are unchanged", () => {
  const a = src("components/TokenAvatar.tsx");
  assert.match(a, /const url = sized \? sizedLogoSrc\(logoSrc\(src\), size\) : logoSrc\(src\);/);
  assert.match(a, /export function RemoteImg\(\{ src, alt, size, className, fallback, style, sized = false \}/, "off unless asked");
  const avatar = a.slice(a.indexOf("export function TokenAvatar("), a.indexOf("export function RemoteImgChain("));
  assert.match(avatar, /<RemoteImg\n\s+src=\{src\}\n[^]*?\n\s+sized\n/);
  assert.doesNotMatch(a.slice(a.indexOf("export function RemoteImgChain(")), /sized/);
});

// ── the proxy ────────────────────────────────────────────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let calls = [];
function mockFetch(routes) {
  calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    const r = routes[u];
    if (!r) return new Response("nope", { status: 404 });
    return new Response(r.body, { status: 200, headers: { "content-type": r.type ?? "image/png" } });
  };
}
const R = await import("../app/api/logo/route.ts");
let ipN = 0;
const get = (u, w, ip = `203.0.113.${++ipN}`) => R.GET(new Request(`http://localhost/api/logo?u=${encodeURIComponent(u)}${w === undefined ? "" : `&w=${w}`}`, { headers: { "x-real-ip": ip } }));
const bytesOf = async (r) => new Uint8Array(await r.arrayBuffer());
const LONG = "public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800";
/** A noisy square (so its bytes are a real logo's size, not a flat colour's few hundred). */
async function picture(px, format = "png") {
  const raw = Buffer.alloc(px * px * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 31 + ((i / 3) | 0) * 7 + ((i / (px * 3)) | 0) * 13) & 0xff;
  return new Uint8Array(await sharp(raw, { raw: { width: px, height: px, channels: 3 } })[format]().toBuffer());
}

test("&w=96: a 512 px logo comes back as a 96 px WebP, made once, with the proxy's own headers", { skip: noSharp }, async () => {
  const u = "https://starklaunchy.fun/api/assets/token-logos/big512";
  const PNG = await picture(512);
  mockFetch({ [u]: { body: PNG } });
  const r = await get(u, 96);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/webp");
  assert.equal(r.headers.get("cache-control"), LONG);
  assert.match(r.headers.get("content-security-policy"), /sandbox/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
  const small = await bytesOf(r);
  const meta = await sharp(small).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["webp", 96, 96]);
  assert.ok(small.length < PNG.length / 4, `${small.length} of ${PNG.length} bytes`);
  assert.equal(calls.length, 1, "one upstream fetch");
  // again, and another width: no upstream call (the copy and the original are both cached), the same bytes
  calls = [];
  assert.deepEqual(await bytesOf(await get(u, 96)), small);
  const w48 = await sharp(await bytesOf(await get(u, 48))).metadata();
  assert.deepEqual([w48.width, w48.height], [48, 48]);
  // without &w=, or with a width that is not on the list: the original bytes exactly, as before
  for (const w of [undefined, "", "97", "512", "abc", "096"]) {
    const o = await get(u, w);
    assert.equal(o.headers.get("content-type"), "image/png", `w=${w}`);
    assert.deepEqual(await bytesOf(o), PNG, `w=${w}`);
  }
  assert.equal(calls.length, 0);
  globalThis.fetch = realFetch;
});

test("&w= never upscales, never touches an SVG or an animated image, and a broken image is the original, not an error", { skip: noSharp }, async () => {
  const tiny = "https://starklaunchy.fun/api/assets/token-logos/tiny64";
  const svg = "https://raw.githubusercontent.com/lifinance/types/main/sized.svg";
  const anim = "https://starklaunchy.fun/api/assets/token-logos/anim";
  const junk = "https://starklaunchy.fun/api/assets/token-logos/junk";
  const huge = "https://starklaunchy.fun/api/assets/token-logos/huge";
  const wide = "https://starklaunchy.fun/api/assets/token-logos/wide";
  const TINY = await picture(64);
  const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><circle cx="256" cy="256" r="200"/></svg>');
  const frame = (c) => sharp({ create: { width: 128, height: 128, channels: 3, background: c } }).png().toBuffer();
  const ANIM = new Uint8Array(await sharp([await frame("#f00"), await frame("#00f")], { join: { animated: true } }).gif().toBuffer());
  assert.equal((await sharp(ANIM).metadata()).pages, 2, "the fixture is animated");
  const JUNK = new Uint8Array(4000); JUNK.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // more pixels than the cap (2048 x 2048), yet under the proxy's 512 KB byte cap
  const HUGE = new Uint8Array(await sharp({ create: { width: 2100, height: 2100, channels: 3, background: "#123456" } }).png().toBuffer());
  assert.ok(HUGE.length < 512 * 1024);
  const WIDE = new Uint8Array(await sharp({ create: { width: 1024, height: 512, channels: 3, background: "#aa5511" } }).jpeg().toBuffer());
  mockFetch({ [tiny]: { body: TINY }, [svg]: { body: SVG, type: "image/svg+xml" }, [anim]: { body: ANIM, type: "image/gif" }, [junk]: { body: JUNK }, [huge]: { body: HUGE }, [wide]: { body: WIDE, type: "image/jpeg" } });
  for (const [u, body, type] of [[tiny, TINY, "image/png"], [svg, SVG, "image/svg+xml"], [anim, ANIM, "image/gif"], [junk, JUNK, "image/png"], [huge, HUGE, "image/png"]]) {
    for (const w of [48, 96]) {
      const r = await get(u, w);
      assert.equal(r.status, 200, u);
      assert.equal(r.headers.get("content-type"), type, u);
      assert.equal(r.headers.get("cache-control"), LONG, u);
      assert.deepEqual(await bytesOf(r), body, `${u} at ${w}: the original bytes`);
    }
  }
  assert.match((await get(svg, 96)).headers.get("content-disposition") ?? "", /^attachment/, "an SVG still goes out as an attachment");
  // not square: the SHORTER side is the asked width, so a cover-fitted avatar is never stretched from fewer pixels
  const m = await sharp(await bytesOf(await get(wide, 96))).metadata();
  assert.deepEqual([m.format, m.width, m.height], ["webp", 192, 96]);
  globalThis.fetch = realFetch;
});

test("&w= changes none of the proxy's refusals: other hosts, http, HTML posing as an image, oversized bytes", async () => {
  const html = "https://raw.githubusercontent.com/someone/repo/main/evil-sized.png";
  const big = "https://assets.relay.link/icons/big-sized.png";
  const over = new Uint8Array(600 * 1024); over.set([0x89, 0x50, 0x4e, 0x47]);
  mockFetch({ [html]: { body: new TextEncoder().encode("<!doctype html><script>alert(1)</script>") }, [big]: { body: over }, "https://evil.example/x.png": { body: over.subarray(0, 100) } });
  for (const u of ["https://evil.example/x.png", "http://starklaunchy.fun/a.png", "https://169.254.169.254/latest/meta-data", html, big]) assert.equal((await get(u, 96)).status, 404, u);
  assert.ok(!calls.includes("https://evil.example/x.png"), "an off-list host is never fetched");
  globalThis.fetch = realFetch;
});

test("the route: width from the allowlist only, copies in the one cache under a key no URL can take, bounded by bytes", () => {
  const r = src("app/api/logo/route.ts");
  assert.match(r, /const w = logoWidth\(q\.get\("w"\)\);/);
  assert.match(r, /const wkey = w \? `w\$\{w\}\|\$\{url\}` : "";/);
  assert.throws(() => new URL("w96|https://starklaunchy.fun/a.png"), "a copy's key is not a URL, so it can never be a logo's own key");
  // every check of the proxy runs before any resize: the copy is made from a cached, already-checked original
  assert.ok(r.indexOf("if (url.length > 1024 || !proxyable(url)) return notFound();") < r.indexOf("const w = logoWidth("));
  assert.match(r, /if \(!\("bytes" in hit\)\) return notFound\(\);\n  return w \? sized\(wkey, hit, w\) : image\(hit\);/);
  assert.match(r, /const MAX_ENTRIES = 4_000;/);
  assert.match(r, /const MAX_CACHE_BYTES = 48 \* 1024 \* 1024;/, "memory stays bounded by bytes, whatever the entry count");
  assert.match(r, /if \(cache\.size <= MAX_ENTRIES && g\.__logoCacheBytes! <= MAX_CACHE_BYTES\) break;/);
  // a copy that is only late is the original, cached briefly; one that cannot be made is not retried for 10 min
  assert.match(r, /return image\(hit, !got\);/);
  assert.match(r, /"cache-control": brief \? "public, max-age=300" : "public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800"/);
  assert.match(r, /if \(have && "miss" in have && Date\.now\(\) - have\.at < MISS_TTL_MS\) return image\(hit\);/);
  const z = src("lib/server/logoResize.ts");
  assert.match(z, /import\(\/\* turbopackOptional: true \*\/ "sharp"\)\.then\([^\n]*, \(\) => null\)/, "sharp loads lazily, behind a guard");
  assert.doesNotMatch(z, /^import .* from "sharp"/m, "never a static import: a build without sharp still serves originals");
  assert.match(z, /limitInputPixels: MAX_INPUT_PIXELS/);
  assert.match(z, /withoutEnlargement: true/);
  assert.match(z, /const RESIZABLE = new Set\(\["image\/png", "image\/jpeg", "image\/webp", "image\/gif", "image\/avif"\]\);/, "no SVG, no .ico");
});

test("resizes are queued two at a time and a full queue answers \"later\" (the original), never an error", { skip: noSharp }, async () => {
  const { resizeLogo } = await import("../lib/server/logoResize.ts");
  const PNG = await picture(256);
  const out = await Promise.all(Array.from({ length: 140 }, () => resizeLogo(PNG, "image/png", 48)));
  const made = out.filter((x) => x instanceof Uint8Array).length, later = out.filter((x) => x === "later").length;
  assert.equal(made + later, 140, "nothing else, nothing thrown");
  assert.equal(made, 102, "2 running + 100 waiting");
  assert.equal(later, 38);
  // and the queue drains: the next one is made
  assert.ok((await resizeLogo(PNG, "image/png", 48)) instanceof Uint8Array);
  for (const [bytes, type, w] of [[PNG, "image/svg+xml", 48], [PNG, "image/x-icon", 48], [PNG, "image/png", 0], [PNG, "image/png", 47.5], [new Uint8Array(0), "image/png", 48]]) assert.equal(await resizeLogo(bytes, type, w), "keep");
});
