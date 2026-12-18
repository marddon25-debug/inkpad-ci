import assert from "node:assert/strict";
import { test } from "node:test";
import { notFromThisSite } from "../lib/server/sameSite.ts";

const req = (headers) => new Request("http://10.0.0.1:3100/launchpad/api/sol-rpc", { method: "POST", headers });
const SITE = "https://unipad.club/launchpad";

test("RPC doors refuse scripts with no Origin (audit 2026-11-02 SEC-1)", () => {
  assert.match(notFromThisSite(req({ host: "unipad.club" }), SITE), /this site's pages only/);
  assert.match(notFromThisSite(req({ host: "unipad.club", "sec-fetch-site": "cross-site" }), SITE), /this site's pages only/);
});
test("RPC doors refuse other origins, including a junk Origin", () => {
  assert.match(notFromThisSite(req({ host: "unipad.club", origin: "https://evil.example" }), SITE), /Cross-origin/);
  assert.match(notFromThisSite(req({ host: "unipad.club", origin: "null" }), SITE), /Cross-origin/);
});
test("the site's own pages pass: matching host, the public site URL behind a proxy, or same-origin fetch metadata", () => {
  assert.equal(notFromThisSite(req({ host: "unipad.club", origin: "https://unipad.club" }), SITE), null);
  assert.equal(notFromThisSite(req({ host: "starkpad-fun.internal:3000", origin: "https://unipad.club" }), SITE), null);
  assert.equal(notFromThisSite(req({ host: "starkpad-fun.fly.dev", origin: "https://starkpad-fun.fly.dev" }), SITE), null);
  assert.equal(notFromThisSite(req({ host: "unipad.club", "sec-fetch-site": "same-origin" }), SITE), null);
});
