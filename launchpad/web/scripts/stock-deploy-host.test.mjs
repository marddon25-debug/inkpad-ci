// starkpad.fun's catch-all host rule (next.config.js) sends every non-STARKPad page home to /starknet. The stock route B
// deploy console (/owner/stocks-deploy) must get through it (2026-12-13: on the live site the console bounced home), and
// nothing else under /owner may. Checked with the same path matcher Next uses for redirects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { pathToRegexp } = require("next/dist/compiled/path-to-regexp");
const cfg = readFileSync(new URL("../next.config.js", import.meta.url), "utf8");

test("starkpad.fun catch-all lets the stock deploy console through and nothing else under /owner", () => {
  const m = /\{ source: "(\/:page\(\(\?![^"]+\)\[\^\/\.\]\+\)\/:rest\*)", has: starkpad, destination: "\/starknet"/.exec(cfg);
  assert.ok(m, "the starkpad.fun catch-all rule is there");
  const redirects = (p) => pathToRegexp(m[1], [], {}).test(p);
  assert.equal(redirects("/owner/stocks-deploy"), false);
  assert.equal(redirects("/owner/stocks-deploy/"), false);
  // owner 2026-12-16: the owner stats page (/owner/stats, owner-wallet gated by its own API) also opens on starkpad.fun
  assert.equal(redirects("/owner/stats"), false);
  assert.equal(redirects("/owner/stats/"), false);
  for (const p of ["/owner", "/owner/other", "/owner/stocks-deployx", "/owner/stocks-deploy/x", "/owner/statsx", "/owner/stats/x", "/bridge", "/create"]) {
    assert.equal(redirects(p), true, `${p} still goes home on starkpad.fun`);
  }
  assert.equal(redirects("/starknet/x"), false);
});
