import assert from "node:assert/strict";
import { test } from "node:test";
import { withStandardMeta } from "../lib/launchMeta.ts";

test("launch metadata carries the standard keys indexers read, beside ours", () => {
  const meta = { description: "d", sector: "defi", utilityUrl: "https://unipad.club/", socials: { website: "https://unipad.club/", twitter: "https://x.com/unipad_arc", telegram: "https://t.me/unipad_official" }, logo: "data:image/webp;base64,AAAA" };
  const out = withStandardMeta(meta, { name: "UniPad", symbol: "UNIPAD", image: "https://unipad.club/launchpad/api/token-image/abc" });
  assert.equal(out.image, "https://unipad.club/launchpad/api/token-image/abc");
  assert.equal(out.twitter, "https://x.com/unipad_arc");
  assert.equal(out.telegram, "https://t.me/unipad_official");
  assert.equal(out.website, "https://unipad.club/");
  assert.equal(out.external_url, "https://unipad.club/");
  assert.equal(out.name, "UniPad");
  assert.deepEqual(out.socials, meta.socials, "our own keys are untouched");
  assert.equal(out.logo, meta.logo);
});

test("no image or junk links are written", () => {
  const out = withStandardMeta({ description: "d", socials: { twitter: "javascript:alert(1)", website: "" } }, { name: "A", symbol: "A", image: "data:image/png;base64,AA" });
  assert.equal(out.image, undefined);
  assert.equal(out.twitter, undefined);
  assert.equal(out.external_url, undefined);
});
