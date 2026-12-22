// INK Launcher's own site shows INK Launcher and nothing else: the shared app's other pages (another site's name on
// them) are redirected to INK's page of the same kind or to its home (next.config.js, patches/web-zz-ink-only.patch).
// The rules are run here through the matcher Next itself uses; ci/inkpad-e2e.mjs asks the built site the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire, register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(import.meta.url);
const { pathToRegexp, compile } = require("next/dist/compiled/path-to-regexp");
const BP = "/launchpad";

async function rules(env) {
  const keep = {};
  for (const [k, v] of Object.entries(env)) { keep[k] = process.env[k]; process.env[k] = v; }
  const id = require.resolve("../next.config.js");
  delete require.cache[id];
  try { return await require(id).redirects(); } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
/** Where a request goes (one hop), or null when no rule matches: Next's own order, options and host test. */
function hop(list, host, path) {
  for (const r of list) {
    if ((r.has ?? []).some((h) => h.type !== "host" || !new RegExp(`^${h.value}$`).test(host))) continue;
    if (r.missing) continue;
    const src = r.basePath === false ? r.source : r.source === "/" ? BP : BP + r.source;
    const keys = [];
    const m = pathToRegexp(src, keys, { strict: true, sensitive: false, delimiter: "/" }).exec(path);
    if (!m) continue;
    const params = {};
    keys.forEach((k, i) => { if (m[i + 1] !== undefined) params[k.name] = k.modifier === "*" || k.modifier === "+" ? m[i + 1].split("/") : m[i + 1]; });
    if (/^https?:/.test(r.destination)) return r.destination;
    const to = compile(r.destination, { validate: false })(params);
    return r.basePath === false ? to : to === "/" ? BP : BP + to;
  }
  return null;
}
const OWN = { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun,www.inklauncher.fun", NEXT_PUBLIC_BASE_PATH: BP };
const A = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4";

test("INK's own site: every shared page opens INK's page of that kind, or its home", async () => {
  const list = await rules(OWN);
  for (const host of ["inklauncher.fun", "some-preview.vercel.app", "127.0.0.1"]) {
    const at = (p) => hop(list, host, p);
    assert.equal(at("/"), "/launchpad/ink", host);
    assert.equal(at("/launchpad"), "/launchpad/ink", host);
    assert.equal(at("/launch"), "/launchpad/ink/launch");
    assert.equal(at("/docs"), "/launchpad/ink/docs");
    assert.equal(at("/launchpad/create"), "/launchpad/ink/launch");
    assert.equal(at(`/launchpad/token/${A}`), `/launchpad/ink/token/${A}`);
    for (const p of ["terminal", "bridge", "tools", "docs", "portfolio", "bundle"]) assert.equal(at(`/launchpad/${p}`), `/launchpad/ink/${p}`, p);
    for (const p of ["board", "copytrade", "dapps", "otc", "lock", "starknet", "starknet/docs", "zkpad", "swap/elysium", "chain/base-mainnet", "terms", "admin", "stocks/x/y", "inky", "token/not-an-address"]) assert.equal(at(`/launchpad/${p}`), "/launchpad/ink", p);
  }
});

test("INK's own pages, the API, build files and public files are never redirected", async () => {
  const list = await rules(OWN);
  for (const p of ["/launchpad/ink", "/launchpad/ink/launch", "/launchpad/ink/bundle", `/launchpad/ink/token/${A}`, `/launchpad/ink/token/${A}/card.png`, "/launchpad/ink/card.png", "/launchpad/api/tokens", `/launchpad/api/ink-token/${A}/logo`,
    "/launchpad/_next/static/chunks/a.js", "/launchpad/inkpad-512.png", "/launchpad/logos/eth.png", "/launchpad/robots.txt", "/launchpad/sitemap.xml", "/launchpad/unipad-sw.js"]) assert.equal(hop(list, "inklauncher.fun", p), null, p);
});

test("a build that serves other chains keeps its pages; only INK's own domain is INK's there", async () => {
  const list = await rules({ ...OWN, NEXT_PUBLIC_CHAINS: "arc-mainnet,ink-mainnet" });
  assert.equal(hop(list, "inklauncher.fun", "/launchpad/board"), "/launchpad/ink");
  assert.equal(hop(list, "example.org", "/launchpad/board"), null);
  assert.equal(hop(list, "example.org", "/launchpad/create"), null);
  const none = await rules({ ...OWN, NEXT_PUBLIC_CHAINS: "arc-mainnet,ink-mainnet", NEXT_PUBLIC_INKPAD_HOSTS: "" });
  assert.equal(hop(none, "example.org", "/launchpad/board"), null);
});

test("INK's own site is a build that serves Ink alone", async () => {
  const { inkpadSite, inkOwnHost } = await import("../lib/inkpad/site.ts");
  assert.equal(inkpadSite("ink-mainnet"), true);
  assert.equal(inkpadSite(" ink-mainnet , "), true);
  for (const v of ["", undefined, "arc-mainnet", "arc-mainnet,ink-mainnet"]) assert.equal(inkpadSite(v), false, String(v));
  assert.equal(inkOwnHost(["inkpad.localhost", "inklauncher.fun", "www.inklauncher.fun"]), "inklauncher.fun");
  assert.equal(inkOwnHost(["inkpad.localhost"]), "inkpad.localhost");
});
