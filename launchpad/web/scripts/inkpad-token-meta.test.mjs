// A token's public metadata document and logo file (lib/inkpad/tokenMeta.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { inkCardLogo, inkLogoBytes, inkTokenMetadata } = await import("../lib/inkpad/tokenMeta.ts");
const A = "0x1111111111111111111111111111111111111111";
const t = { address: A, chainId: 57073, name: "Squid", symbol: "SQD", decimals: 18, totalSupply: "1000", description: "d", logoURI: "data:image/png;base64,iVBORw0KGgo=", website: "", creator: A, socials: { website: "https://squid.example", twitter: "https://x.com/squid", telegram: "javascript:alert(1)" } };

test("the logo: a small raster data URI gives its type and bytes; anything else gives none", () => {
  assert.deepEqual(inkLogoBytes(t.logoURI), { mime: "image/png", base64: "iVBORw0KGgo=" });
  assert.equal(inkLogoBytes("data:image/jpg;base64,AAAA").mime, "image/jpeg");
  for (const bad of ["", null, undefined, "https://x.example/a.png", "data:image/svg+xml;base64,AAAA", "data:image/png;base64,<script>"]) assert.equal(inkLogoBytes(bad), null);
});
test("the document names the token, points at the logo file and carries only https links", () => {
  const m = inkTokenMetadata(t, "https://inklauncher.fun/launchpad", "https://inklauncher.fun/launchpad/ink/token/" + A);
  assert.equal(m.image, `https://inklauncher.fun/launchpad/api/ink-token/${A}/logo`);
  assert.deepEqual(m.links, { website: "https://squid.example", twitter: "https://x.com/squid" });
  assert.equal(m.name, "Squid"); assert.equal(m.symbol, "SQD"); assert.equal(m.chainId, 57073); assert.equal(m.launchpad, "INK Launcher");
});
test("a token with no logo and no links says so with empty fields, never an invented one", () => {
  const m = inkTokenMetadata({ ...t, logoURI: "", socials: {} }, "https://x.example", "https://x.example/p");
  assert.equal(m.image, ""); assert.deepEqual(m.links, {});
});
test("the share card draws a logo only when the file really is the PNG or JPEG it says it is", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", jpg = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  assert.equal(inkCardLogo(png), png); assert.equal(inkCardLogo(jpg), jpg);
  for (const bad of ["", null, "data:image/webp;base64,UklGRg==", "data:image/png;base64,/9j/4AAQSkZJRg==", "data:image/jpeg;base64,AAAA", "https://x.example/a.png"]) assert.equal(inkCardLogo(bad), "", String(bad));
});
