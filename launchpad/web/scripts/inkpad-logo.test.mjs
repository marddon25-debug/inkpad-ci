// A launch's logo: small enough for the chain on every browser (Safari writes no WebP), as sharp as fits, and a picture the
// link-preview card can draw whatever it was written as.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
const { inkLogoBare, inkLogoPick } = await import("../lib/inkpad/logoFile.ts");
const { inkDrawableLogo } = await import("../lib/inkpad/server/cardLogo.ts");
const sharp = (await import("sharp")).default;

/** A browser's writer: how many characters a picture takes, by type, size and quality. */
const writer = (per) => { const asked = []; const w = (type, px, q) => { asked.push(`${type.slice(6)}${px}`); const n = Math.round(px * px * per[type.slice(6)] * (type === "image/png" ? 1 : q)); return `data:${type};base64,`.padEnd(n, "A"); }; return { w, asked }; };
const type = (s) => s.slice(5, s.indexOf(";"));

test("Chrome, Edge, Firefox: the sharpest WebP that fits, a smaller one when it does not", () => {
  const easy = writer({ webp: 0.2 });
  assert.equal(type(inkLogoPick(easy.w, { webp: true, clear: false, most: 4000 }, 2400)), "image/webp");
  assert.deepEqual(easy.asked, ["webp96"], "the largest copy fits: nothing smaller is tried");
  const hard = writer({ webp: 0.6 });
  const out = inkLogoPick(hard.w, { webp: true, clear: true, most: 4000 }, 2400);
  assert.ok(out.length <= 2400 && hard.asked.at(-1) === "webp80", `${out.length} ${hard.asked}`);
});

test("an iPhone (no WebP): a photo is written as a JPEG and is taken; as a PNG it was refused", () => {
  const phone = writer({ png: 3.8, jpeg: 0.3 });
  const out = inkLogoPick(phone.w, { webp: false, clear: false, most: 4032 }, 2400);
  assert.equal(type(out), "image/jpeg");
  assert.ok(out.length <= 2400, String(out.length));
  assert.ok(!phone.asked.some((a) => a.startsWith("png")), "a photo is never tried as a PNG");
});

test("an iPhone: a see-through logo stays see-through while it is sharp enough, else it goes on white", () => {
  const flat = writer({ png: 0.5, jpeg: 0.3 });
  assert.equal(type(inkLogoPick(flat.w, { webp: false, clear: true, most: 800 }, 2400)), "image/png");
  assert.deepEqual(flat.asked, ["png80", "png64"]);
  const rich = writer({ png: 3, jpeg: 0.3 });
  assert.equal(type(inkLogoPick(rich.w, { webp: false, clear: true, most: 800 }, 2400)), "image/jpeg");
});

test("a small picture is never blown up past itself, and one that cannot fit comes back as its smallest copy", () => {
  const small = writer({ webp: 0.2 });
  inkLogoPick(small.w, { webp: true, clear: false, most: 60 }, 2400);
  assert.deepEqual(small.asked, ["webp60"]);
  const dot = writer({ webp: 0.2 });
  inkLogoPick(dot.w, { webp: true, clear: false, most: 1 }, 2400);
  assert.deepEqual(dot.asked, ["webp40"]);
  const never = writer({ webp: 9 });
  const out = inkLogoPick(never.w, { webp: true, clear: false, most: 4000 }, 2400);
  assert.ok(out.length > 2400 && never.asked.at(-1) === "webp40", "the form says it could not be made small enough");
});

test("the browser's colour profile is taken out of a logo: the same picture, smaller; anything else comes back untouched", async () => {
  const w = 40, dots = Buffer.alloc(w * w * 4);
  for (let i = 0; i < w * w; i++) { dots[i * 4] = (i * 7) % 256; dots[i * 4 + 1] = (i * 3) % 200; dots[i * 4 + 2] = 220 - (i % 90); dots[i * 4 + 3] = i % w < 8 ? 0 : 255; }
  const src = () => sharp(dots, { raw: { width: w, height: w, channels: 4 } }).withIccProfile("srgb");
  const look = async (b) => ({ icc: !!(await sharp(b).metadata()).icc, dots: await sharp(b).ensureAlpha().raw().toBuffer() });
  for (const [mime, bytes] of [["webp", await src().webp({ quality: 70 }).toBuffer()], ["png", await src().png().toBuffer()], ["jpeg", await src().flatten({ background: "#fff" }).jpeg({ quality: 70 }).toBuffer()]]) {
    const out = inkLogoBare(`data:image/${mime};base64,${bytes.toString("base64")}`), bare = Buffer.from(out.split(",")[1], "base64");
    const a = await look(bytes), z = await look(bare);
    assert.ok(a.icc && !z.icc && bare.length < bytes.length - 300, `${mime}: ${bytes.length} -> ${bare.length} bytes`);
    assert.ok(a.dots.equals(z.dots), `${mime}: every dot as it was`);
    assert.equal(inkLogoBare(out), out, `${mime}: nothing left to take`);
  }
  const png = (await src().png().toBuffer()).toString("base64");
  for (const odd of ["", "data:,", "data:image/webp;base64,UklGRg==", "data:image/webp;base64,UklGRv////9XRUJQVlA4WP///38=", "data:image/jpeg;base64,/9j/4AAA", "data:image/gif;base64,R0lGODlhAQABAAAAACw=", "data:image/png;base64,***", `data:image/png;base64,${png.slice(0, 80)}`]) assert.equal(inkLogoBare(odd), odd, odd.slice(0, 44));
});

test("the share card gets a PNG of the coin's size from a WebP, GIF, JPEG or PNG logo, and none from a broken one", async () => {
  const src = sharp({ create: { width: 56, height: 56, channels: 4, background: { r: 20, g: 40, b: 220, alpha: 1 } } });
  for (const [mime, bytes] of [["webp", await src.clone().webp().toBuffer()], ["gif", await src.clone().gif().toBuffer()], ["jpeg", await src.clone().jpeg().toBuffer()], ["png", await src.clone().png().toBuffer()]]) {
    const out = await inkDrawableLogo(`data:image/${mime};base64,${bytes.toString("base64")}`, 232);
    assert.ok(out.startsWith("data:image/png;base64,"), mime);
    const { data, info } = await sharp(Buffer.from(out.split(",")[1], "base64")).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [232, 232], mime);
    const mid = (116 * 232 + 116) * info.channels;
    assert.ok(data[mid] < 60 && data[mid + 1] < 80 && data[mid + 2] > 180, `${mime}: its own colour (${[...data.subarray(mid, mid + 3)]})`);
  }
  const png = (await src.clone().png().toBuffer()).toString("base64");
  for (const bad of ["", null, undefined, "https://x.example/a.png", "data:image/svg+xml;base64,AAAA", "data:image/webp;base64,UklGRg==", `data:image/png;base64,${png.slice(0, 60)}`]) assert.equal(await inkDrawableLogo(bad, 232), "", String(bad).slice(0, 40));
});
