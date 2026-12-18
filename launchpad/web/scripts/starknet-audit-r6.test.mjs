// The four STARKPad findings of the 2026-11-02 audit (r6-nonevm-2/-7/-8 + the bundle desk 404), pinned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const L = await import("../lib/starknet/links.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const walk = (d) => readdirSync(new URL(`../${d}`, import.meta.url)).flatMap((f) => (statSync(new URL(`../${d}/${f}`, import.meta.url)).isDirectory() ? walk(`${d}/${f}`) : [`${d}/${f}`]));

test("r6-nonevm-2: links to Arc tokens carry unipad.club's /launchpad basePath", () => {
  assert.equal(L.arcTokenUrl("0xEd48"), "https://unipad.club/launchpad/token/0xEd48?chain=arc-mainnet");
  for (const f of walk("components/starknet").filter((f) => /\.tsx?$/.test(f))) assert.ok(!/unipad\.club\/token\//.test(read(f)), `${f}: a bare unipad.club/token link is a 404`);
  assert.match(read("components/starknet/MirrorTab.tsx"), /arcTokenUrl\(arcToken\)/);
  assert.match(read("components/starknet/MirrorCardBody.tsx"), /arcTokenUrl\(m\.arcToken\)/); // the card body (MirrorCard is the light shell that loads it)
});

test("r6-nonevm-7: /starknet/curve has a page (UniPad's redirect lands on it), sending to the Discover tab", () => {
  const p = "app/(site)/starknet/curve/page.tsx";
  assert.ok(existsSync(new URL(`../${p}`, import.meta.url)));
  assert.match(read(p), /redirect\("\/starknet#board"\)/);
  assert.match(read("next.config.js"), /destination: `\$\{stark\}\/starknet\/curve`/);
});

test("r6-nonevm-8: STARKPad links are not prefetched off STARKPad's own host", () => {
  for (const h of ["starkpad.fun", "www.starkpad.fun", "localhost", "127.0.0.1"]) assert.ok(L.isStarkpadHost(h), h);
  for (const h of ["unipad.club", "pad.cc", "starkpad.fun.evil.com", "notstarkpad.fun"]) assert.ok(!L.isStarkpadHost(h), h);
  const nav = read("components/Nav.tsx"), foot = read("components/SiteFooter.tsx");
  assert.ok((nav.match(/prefetch=\{noPrefetch\}/g) ?? []).length >= 4, "nav links + logo + mobile menu");
  assert.match(nav, /useOffStarkpad\(\) && stark \? false : undefined/);
  assert.ok((foot.match(/prefetch=\{noPrefetch\}/g) ?? []).length >= 2, "footer logo + links");
});

test("bundle desk: asks ?isCurve (always 200) instead of the page read that 404s for a non-curve token", () => {
  const ad = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(ad, /api\/starknet\/curve\?isCurve=/);
  assert.ok(!/api\/starknet\/curve\?token=/.test(ad));
  const route = read("app/api/starknet/curve/route.ts");
  const branch = route.slice(route.indexOf('if (q("isCurve"))'), route.indexOf('if (q("isCurve"))') + 400);
  assert.match(branch, /json\(\{ curve: !!r && !r\.curve\.migrated \}\)/);
  assert.ok(!/status: 404/.test(branch));
});
