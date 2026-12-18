// The token page's link row (app/(site)/terminal/[address]/page.tsx): each distinct URL once (lib/distinctLinks.ts).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const ROOT = new URL("../", import.meta.url);
const L = await import(new URL("lib/distinctLinks.ts", ROOT));

test("the same link stored twice shows once", () => {
  const twice = [{ type: "twitter", url: "https://x.com/STARKPerps" }, { type: "x", url: "https://x.com/STARKPerps" }];
  assert.deepEqual(L.distinctLinks(twice), [twice[0]]);
});

test("the same destination written differently is one link", () => {
  const same = ["https://x.com/STARKPerps", "http://www.twitter.com/starkperps/", "x.com/STARKPerps#top", "https://mobile.twitter.com/STARKPerps"];
  assert.equal(new Set(same.map(L.normalizeLinkUrl)).size, 1);
  assert.equal(L.distinctLinks(same.map((url) => ({ url }))).length, 1);
});

test("different links all stay, in their order", () => {
  const links = [{ type: "twitter", url: "https://x.com/a" }, { type: "telegram", url: "https://t.me/a" }, { type: "twitter", url: "https://x.com/b" }, { type: "web", url: "https://example.org/Docs" }, { type: "web", url: "https://example.org/docs" }];
  assert.deepEqual(L.distinctLinks(links), links);
});

test("a link already shown in the row (the website) is not repeated; empty URLs are dropped", () => {
  const links = [{ type: "web", url: "https://www.example.org/" }, { type: "x", url: "" }, { type: "x", url: "https://x.com/a" }];
  assert.deepEqual(L.distinctLinks(links, ["https://example.org"]), [links[2]]);
});

test("the token page filters its link row and leaves the stored info alone", () => {
  const page = fs.readFileSync(new URL("app/(site)/terminal/[address]/page.tsx", ROOT), "utf8");
  assert.match(page, /distinctLinks\(d\.info\.socials, d\.info\.websites\.slice\(0, 1\)\)\.map\(/);
  assert.doesNotMatch(page, /\{d\.info\.socials\.map\(/);
});
