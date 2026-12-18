// $ELYSPAD off unipad.club's Elysium listings (owner 2026-11-08), kept on elysium.unipad.club (lib/elysium/brandHidden.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { hiddenOnHost, filterListForHost } = await import("../lib/elysium/brandHidden.ts");

const ELYSPAD = "0x75fd3a84395a642597447126846ae00d58f10d57";
const UNIPAD = "0x1a47c4b439d1c7a17df56b4aebf2ffece809811e";
const list = () => ({
  ready: true, total: 3,
  counts: { all: 51491, boxa: 16268, elyspad: 1, unipad: 3 },
  tokens: [{ address: "0x8df4f3aa00000000000000000000000000000001", launchpad: "boxa" }, { address: ELYSPAD.toUpperCase().replace("0X", "0x"), launchpad: "elyspad" }, { address: UNIPAD, launchpad: "boxa" }],
});

test("brand hidden: $ELYSPAD hidden on unipad.club and any non-ElysPad host, shown on the ElysPad site", () => {
  for (const h of ["unipad.club", "www.unipad.club", "unipad.club:443", "localhost:3000", null, undefined]) assert.equal(hiddenOnHost(h, ELYSPAD), true, String(h));
  for (const h of ["elysium.unipad.club", "elyspad.fun", "elyspad.unipad.club", "elysium.localhost:3000"]) assert.equal(hiddenOnHost(h, ELYSPAD), false, h);
  assert.equal(hiddenOnHost("unipad.club", UNIPAD), false);
});

test("brand hidden: the list drops it on unipad.club and its counts come out of All and its launchpad chip", () => {
  const out = filterListForHost(list(), "unipad.club");
  assert.deepEqual(out.tokens.map((t) => t.address), ["0x8df4f3aa00000000000000000000000000000001", UNIPAD]);
  assert.equal(out.counts.all, 51490);
  assert.equal("elyspad" in out.counts, false); // no "ElysPad 0" chip
  assert.equal(out.counts.boxa, 16268);
  assert.equal(out.total, 2);
  assert.equal(out.ready, true);
});

test("brand hidden: counts are index-wide, so they come out even when the token is not on this page", () => {
  const l = list(); l.tokens = l.tokens.filter((t) => t.launchpad !== "elyspad"); l.total = 2;
  const out = filterListForHost(l, "unipad.club");
  assert.equal(out.tokens.length, 2);
  assert.equal(out.total, 2);
  assert.equal(out.counts.all, 51490);
});

test("brand hidden: the ElysPad site gets the list untouched; malformed lists pass through", () => {
  const l = list();
  assert.equal(filterListForHost(l, "elysium.unipad.club"), l);
  assert.deepEqual(filterListForHost({ error: "x" }, "unipad.club"), { error: "x" });
  assert.equal(filterListForHost(null, "unipad.club"), null);
});

test("brand hidden: wired into the market proxy (tokens only), trending bar and Boxa tracker", () => {
  const proxy = readFileSync(new URL("../app/api/elysium/market/[...path]/route.ts", import.meta.url), "utf8");
  assert.match(proxy, /sub === "tokens" && c\.status === 200[\s\S]*filterListForHost\(/);
  assert.match(proxy, /Vary: "Host"/);
  assert.match(readFileSync(new URL("../components/TrendingBar.tsx", import.meta.url), "utf8"), /hiddenOnHost\(window\.location\.hostname, i\.address\)/);
  assert.match(readFileSync(new URL("../app/(site)/elysium/boxa-score/page.tsx", import.meta.url), "utf8"), /useState\(UNIPAD_ELYSIUM_TOKEN\)/);
});
